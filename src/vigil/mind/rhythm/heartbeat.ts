import { type Cause, Duration, Effect, Ref } from "effect"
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

/** What every heartbeat does, breathing or not. */
interface HeartbeatShape<A> {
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
  /** What one beat spends; defaults to the breath's nominal cost. */
  readonly cost?: number
  /**
   * Whether the beat is resting (asleep). While resting, arriving input is
   * held in the inbox instead of drained, and the wait is the fixed rest
   * interval rather than the waking breath.
   */
  readonly resting?: Effect.Effect<boolean>
  /** The fixed wait between resting beats; defaults to `interval`. */
  readonly restInterval?: Duration.Input
  /**
   * Runs once when the configured hard stop ends the loop, before it returns.
   * Without a hard stop it never runs: the heartbeat lives until interrupted.
   */
  readonly onStopped?: Effect.Effect<void>
}

/** A heartbeat with no budget: the wait is only the rhythm's. */
export interface StillHeartbeat<A = never> extends HeartbeatShape<A> {
  readonly breath?: undefined
  readonly breathConfig?: undefined
  readonly onBreath?: undefined
  readonly localDay?: undefined
}

/** A heartbeat that breathes against the day's budget. */
export interface BreathingHeartbeat<A = never> extends HeartbeatShape<A> {
  /**
   * The rhythm of this life: the wait is the breath's, adapted beat by beat
   * and stretched by the day's budget. The Ref is updated in place, and every
   * change is handed to `onBreath` so it can be saved.
   */
  readonly breath: Ref.Ref<Breath>
  readonly breathConfig?: BreathConfig
  /**
   * The room's local day, `YYYY-MM-DD`, derived from beats lived - never the
   * wall-clock date. The budget resets when it changes: dawn is the rollover.
   */
  readonly localDay: Effect.Effect<string>
  /** After every change of breath, so the caller can persist it. */
  readonly onBreath?: (breath: Breath) => Effect.Effect<void>
}

export type HeartbeatOptions<A = never> = StillHeartbeat<A> | BreathingHeartbeat<A>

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
    // A breathing life has a budget to keep, and a day it belongs to. Both are
    // handed in together: the heartbeat itself never reads the wall clock.
    const beating =
      options.breath === undefined
        ? null
        : {
            breath: options.breath,
            config: options.breathConfig ?? defaultBreathConfig,
            localDay: options.localDay,
            onBreath: options.onBreath,
          }
    const cost = options.cost ?? beating?.config.costPerTick ?? defaultBreathConfig.costPerTick

    const persist = (next: Breath): Effect.Effect<void> =>
      beating?.onBreath === undefined ? Effect.void : beating.onBreath(next)

    /** Change the breath in place and optionally report the new state. */
    const breathe = (change: (before: Breath) => Breath, emit = true): Effect.Effect<void> =>
      Effect.gen(function* () {
        const current = beating
        if (current === null) return
        const next = change(yield* Ref.get(current.breath))
        yield* Ref.set(current.breath, next)
        if (emit) yield* persist(next)
      })

    const beat = () =>
      Effect.gen(function* () {
        // Rest holds the inbox: what arrives while asleep waits for waking.
        const resting = options.resting === undefined ? false : yield* options.resting
        const input = resting || inbox === undefined ? [] : yield* inbox.drain(options.maxInputsPerTick)
        // Dawn rolls the budget before the beat is lived, so the first beat of
        // a new local day wakes with a full one instead of yesterday's dregs.
        // Nothing is emitted: the spend below saves the settled state anyway.
        if (beating !== null) {
          const today = yield* beating.localDay
          yield* breathe((before) => spend(before, 0, today), false)
        }
        const reported = yield* options.tick(input).pipe(
          Effect.catchCause((cause) => options.onError?.(cause) ?? Effect.void),
        )
        // Compute was spent even when the tick failed; a tick that measured its
        // own usage is charged that instead of the nominal cost. The day is read
        // again: a beat lived across dawn is charged to the day it entered.
        if (beating !== null) {
          const today = yield* beating.localDay
          const amount = typeof reported === "number" ? reported : cost
          yield* breathe((before) => spend(before, amount, today))
        }
      })

    /** Whether the day's hard stop is reached; reports it once and says yes. */
    const stopReached = (): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const current = beating
        if (current === null) return false
        if (!hardStopReached(yield* Ref.get(current.breath), current.config)) return false
        if (options.onStopped !== undefined) yield* options.onStopped
        return true
      })

    const wait = Effect.gen(function* () {
      // Rest has its own cadence: fixed, never stretched by input, idling or
      // the day's budget. The waking breath is left exactly as it was.
      const resting = options.resting === undefined ? false : yield* options.resting
      if (resting) {
        yield* Effect.sleep(options.restInterval ?? options.interval)
        return
      }
      const current = beating
      const before = current === null ? undefined : yield* Ref.get(current.breath)
      const interval =
        before === undefined || current === null
          ? options.interval
          : Duration.millis(intervalOf(before, current.config))
      const arrived =
        inbox === undefined
          ? yield* Effect.sleep(interval).pipe(Effect.as(false))
          : yield* Effect.raceFirst(
              Effect.sleep(interval).pipe(Effect.as(false)),
              inbox.awaitInput().pipe(Effect.as(true)),
            )
      if (current !== null) {
        yield* breathe((breath) => (arrived ? arrive(breath, current.config) : idle(breath, current.config)), false)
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
