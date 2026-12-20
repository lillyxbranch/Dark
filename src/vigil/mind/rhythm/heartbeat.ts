import { type Cause, Clock, Duration, Effect, Ref } from "effect"
import {
  arrive,
  type Breath,
  type BreathConfig,
  defaultBreathConfig,
  hardStopReached,
  idle,
  intervalOf,
  spend,
} from "./breathing"
import type { Inbox } from "../perception/inbox"

export interface HeartbeatOptions<A = never> {
  /** Time between ticks when nothing arrives, and no breath adapts it. */
  readonly interval: Duration.Input
  /**
   * One tick of life, with the inputs that woke it (empty on a plain beat).
   * It may report what it spent (tokens) so the breath is charged the real
   * amount; returning nothing falls back to `cost`.
   */
  readonly tick: (input: readonly A[]) => Effect.Effect<number | void, unknown>
  /**
   * The senses' inbox. When present, arriving input wakes the loop before the
   * interval elapses; every tick drains what is waiting, in order.
   */
  readonly inbox?: Inbox<A>
  /** How many inputs one tick may carry (working memory is bounded; the rest wait). Defaults to all. */
  readonly maxInputsPerTick?: number
  /** A failed tick is logged, never fatal. */
  readonly onError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  /**
   * The rhythm of this life. When present it replaces the fixed interval: the
   * wait is the breath's, adapted beat by beat and stretched by the day's
   * budget. The Ref is updated in place, and every change is handed to
   * `onBreath` so it can be saved.
   */
  readonly breath?: Ref.Ref<Breath>
  readonly breathConfig?: BreathConfig
  /** Today, for the budget's day rollover; defaults to the wall date. */
  readonly day?: Effect.Effect<string>
  /** What one beat spends; defaults to the config's nominal cost. */
  readonly cost?: number
  /** After every change of breath, so the caller can persist it. */
  readonly onBreath?: (breath: Breath) => Effect.Effect<void>
  /**
   * Runs once when the configured hard stop ends the loop, before it returns.
   * Without a hard stop it never runs: the heartbeat lives until interrupted.
   */
  readonly onStopped?: Effect.Effect<void>
}

/** The local day of a moment, `YYYY-MM-DD` - how the budget counts days. */
export const dayOf = (date: Date): string => date.toISOString().slice(0, 10)

/**
 * The heartbeat: run a tick, wait, repeat, forever.
 *
 * Waiting is a race between the interval elapsing and input arriving in the
 * inbox - the sleep loses the race, the input stays in the queue, and the tick
 * drains it. An input that lands while a tick is running is seen by the next
 * one immediately. Each tick is failure-isolated, so one bad turn can never end
 * the daemon; the effect only stops when its fiber is interrupted (SIGINT or
 * scope close), which is exactly the intended way for it to stop.
 *
 * With a breath the interval is not fixed: it starts at the base, snaps to the
 * floor when input arrives, stretches toward the ceiling while nothing happens,
 * and stretches further as the day's budget is spent - Vigil throttles itself
 * instead of crashing into a limit. Only when the operator opts into the hard
 * stop does a spent budget end the loop (cleanly, through `onStopped`) instead
 * of merely slowing it.
 */
export const heartbeat = <A = never>(options: HeartbeatOptions<A>): Effect.Effect<void> =>
  Effect.gen(function* () {
    const inbox = options.inbox
    const breath = options.breath
    const config = options.breathConfig ?? defaultBreathConfig
    const cost = options.cost ?? config.costPerTick
    const day = options.day ?? Effect.map(Clock.currentTimeMillis, (now) => dayOf(new Date(now)))

    const persist = (next: Breath): Effect.Effect<void> =>
      options.onBreath === undefined ? Effect.void : options.onBreath(next)

    /** Change the breath in place and optionally report the new state. */
    const breathe = (change: (before: Breath) => Breath, emit = true): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (breath === undefined) return
        const next = change(yield* Ref.get(breath))
        yield* Ref.set(breath, next)
        if (emit) yield* persist(next)
      })

    const beat = () =>
      Effect.gen(function* () {
        const input = inbox === undefined ? [] : yield* inbox.drain(options.maxInputsPerTick)
        const reported = yield* options.tick(input).pipe(
          Effect.catchCause((cause) => options.onError?.(cause) ?? Effect.void),
        )
        // Compute was spent even when the tick failed; a tick that measured its
        // own usage is charged that instead of the nominal cost.
        if (breath !== undefined) {
          const today = yield* day
          const amount = typeof reported === "number" ? reported : cost
          yield* breathe((before) => spend(before, amount, today))
        }
      })

    /** Whether the day's hard stop is reached; reports it once and says yes. */
    const stopReached = (): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (breath === undefined) return false
        if (!hardStopReached(yield* Ref.get(breath), config)) return false
        if (options.onStopped !== undefined) yield* options.onStopped
        return true
      })

    const wait = Effect.gen(function* () {
      const before = breath === undefined ? undefined : yield* Ref.get(breath)
      const interval =
        before === undefined ? options.interval : Duration.millis(intervalOf(before, config))
      const arrived =
        inbox === undefined
          ? yield* Effect.sleep(interval).pipe(Effect.as(false))
          : yield* Effect.raceFirst(
              Effect.sleep(interval).pipe(Effect.as(false)),
              inbox.awaitInput().pipe(Effect.as(true)),
            )
      if (before !== undefined) {
        yield* breathe((current) => (arrived ? arrive(current, config) : idle(current, config)), false)
      }
    })

    // The heartbeat fires at once, then waits between beats - unless the day's
    // hard stop is already reached, in which case it ends before spending more.
    if (yield* stopReached()) return
    for (;;) {
      yield* beat()
      if (yield* stopReached()) return
      yield* wait
    }
  })
