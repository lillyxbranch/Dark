import { type Cause, Clock, Duration, Effect, Queue, Ref } from "effect"
import {
  arrive,
  type Breath,
  type BreathConfig,
  defaultBreathConfig,
  idle,
  intervalOf,
  spend,
} from "./breathing"

/** What woke one tick: the input that cut the wait short, and how long I waited. */
export interface Wake {
  /** Inputs waiting in front of me, oldest first; empty for a plain heartbeat. */
  readonly input: readonly string[]
  /** How long the last wait lasted, in milliseconds; 0 for the first beat. */
  readonly waitedMs: number
}

export interface HeartbeatOptions {
  /** The rhythm itself: read for each wait, updated after every beat. */
  readonly breath: Ref.Ref<Breath>
  /** Fresh input; each item wakes the wait early and reaches the next tick. */
  readonly inbox: Queue.Queue<string>
  readonly tick: (wake: Wake) => Effect.Effect<void, unknown>
  /** A failed tick is logged, never fatal. */
  readonly onError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  /** Called after every change of breath, so the caller can persist it. */
  readonly onBreath?: (breath: Breath) => Effect.Effect<void>
  readonly config?: BreathConfig
  /** Today, for the budget's day rollover; defaults to the wall date. */
  readonly day?: Effect.Effect<string>
  /** What one beat spends; defaults to the config's nominal cost. */
  readonly cost?: number
}

/** The local day of a moment, `YYYY-MM-DD` - how the budget counts days. */
export const dayOf = (date: Date): string => date.toISOString().slice(0, 10)

/**
 * The heartbeat: live one beat, wait a breath, repeat, forever.
 *
 * A beat is a tick; the wait before the next one is the breath's interval,
 * stretched when the day's budget runs low. Fresh input races the wait: it wakes
 * the heartbeat at once and is carried into the next tick, and the breath drops
 * to its floor so Vigil stays quick while the world is talking. Idle waits
 * stretch the breath toward its ceiling, so silence costs little.
 *
 * Each tick is failure-isolated inside the loop, so one bad turn can never end
 * the daemon. The effect only stops when its fiber is interrupted (SIGINT or
 * scope close), which is exactly the intended way for it to stop.
 */
export const heartbeat = (options: HeartbeatOptions): Effect.Effect<never> => {
  const config = options.config ?? defaultBreathConfig
  const cost = options.cost ?? config.costPerTick
  const day = options.day ?? Effect.map(Clock.currentTimeMillis, (now) => dayOf(new Date(now)))

  const persist = (breath: Breath): Effect.Effect<void> =>
    options.onBreath === undefined ? Effect.void : options.onBreath(breath)

  /** Charge one beat, roll the budget's day over, and hand the breath back. */
  const charge = Effect.gen(function* () {
    const today = yield* day
    const next = spend(yield* Ref.get(options.breath), cost, today)
    yield* Ref.set(options.breath, next)
    yield* persist(next)
  })

  /** One beat of life: the tick, then what it cost - even a failed tick was compute. */
  const beat = (taken: string | undefined, waitedMs: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const rest = yield* Queue.clear(options.inbox)
      const input = taken === undefined ? rest : [taken, ...rest]
      yield* options.tick({ input, waitedMs }).pipe(
        Effect.catchCause((cause) => options.onError?.(cause) ?? Effect.void),
      )
      yield* charge
    })

  /** The pause between beats: a whole interval, or less when input arrives. */
  const wait: Effect.Effect<{ readonly taken: string | undefined; readonly waitedMs: number }> =
    Effect.gen(function* () {
      const before = yield* Ref.get(options.breath)
      const started = yield* Clock.currentTimeMillis
      const taken = yield* Effect.race(
        Effect.sleep(Duration.millis(intervalOf(before, config))).pipe(Effect.as(undefined)),
        Queue.take(options.inbox),
      )
      const waitedMs = (yield* Clock.currentTimeMillis) - started
      const next = taken === undefined ? idle(before, config) : arrive(before, config)
      yield* Ref.set(options.breath, next)
      yield* persist(next)
      return { taken, waitedMs }
    })

  return Effect.gen(function* () {
    // Waking up is not waiting: the first beat runs at once, on whatever is here.
    yield* beat(undefined, 0)
    return yield* Effect.forever(
      Effect.gen(function* () {
        const { taken, waitedMs } = yield* wait
        yield* beat(taken, waitedMs)
      }),
    )
  })
}
