import { type Cause, type Duration, Effect } from "effect"

export interface HeartbeatOptions {
  /** Time between ticks. Fixed in v0.1; the adaptive interval arrives later. */
  readonly interval: Duration.Input
  readonly tick: Effect.Effect<void, unknown>
  /** A failed tick is logged, never fatal. */
  readonly onError?: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
}

/**
 * The heartbeat: run a tick, wait the interval, repeat, forever.
 *
 * Each tick is failure-isolated inside the loop, so one bad turn can never end
 * the daemon. The effect only stops when its fiber is interrupted (SIGINT or
 * scope close), which is exactly the intended way for it to stop.
 */
export const heartbeat = (options: HeartbeatOptions): Effect.Effect<never> =>
  Effect.forever(
    Effect.gen(function* () {
      yield* options.tick.pipe(
        Effect.catchCause((cause) => options.onError?.(cause) ?? Effect.void),
      )
      yield* Effect.sleep(options.interval)
    }),
  )
