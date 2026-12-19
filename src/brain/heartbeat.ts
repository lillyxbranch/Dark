import { type Cause, type Duration, Effect } from "effect"
import type { Inbox } from "./inbox"

export interface HeartbeatOptions<A = never> {
  /** Time between ticks when nothing arrives. */
  readonly interval: Duration.Input
  /** One tick of life, with the inputs that woke it (empty on a plain beat). */
  readonly tick: (input: readonly A[]) => Effect.Effect<void, unknown>
  /**
   * The senses' inbox. When present, arriving input wakes the loop before the
   * interval elapses; every tick drains what is waiting, in order.
   */
  readonly inbox?: Inbox<A>
  /** How many inputs one tick may carry (working memory is bounded; the rest wait). Defaults to all. */
  readonly maxInputsPerTick?: number
  /** A failed tick is logged, never fatal. */
  readonly onError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
}

/**
 * The heartbeat: run a tick, wait, repeat, forever.
 *
 * Waiting is a race between the interval elapsing and input arriving in the
 * inbox - the sleep loses the race, the input stays in the queue, and the tick
 * drains it. An input that lands while a tick is running is seen by the next
 * one immediately. Each tick is failure-isolated, so one bad turn can never end
 * the daemon; the effect only stops when its fiber is interrupted (SIGINT or
 * scope close), which is exactly the intended way for it to stop.
 */
export const heartbeat = <A = never>(options: HeartbeatOptions<A>): Effect.Effect<never> =>
  Effect.gen(function* () {
    const inbox = options.inbox
    const beat = () =>
      Effect.gen(function* () {
        const input = inbox === undefined ? [] : yield* inbox.drain(options.maxInputsPerTick)
        yield* options.tick(input).pipe(
          Effect.catchCause((cause) => options.onError?.(cause) ?? Effect.void),
        )
      })
    const wait =
      inbox === undefined
        ? Effect.sleep(options.interval)
        : Effect.raceFirst(Effect.sleep(options.interval), inbox.awaitInput())

    // The heartbeat fires at once, then waits between beats.
    yield* beat()
    yield* Effect.forever(Effect.andThen(wait, beat()))
    return yield* Effect.never
  })
