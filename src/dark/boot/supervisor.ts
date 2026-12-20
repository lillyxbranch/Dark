import { Cause, Clock, Effect, Exit, Scope } from "effect"
import type { EventLog } from "../logging/event-log"

/**
 * How a supervised room restarts after a crash.
 *
 * The defaults are the room's documented policy: wait one second, doubling up
 * to a minute, and treat a life that lasted five minutes as stable enough to
 * start over. Five crashes in a row without a stable life quarantines it.
 */
export interface SupervisionConfig {
  /** The first wait after a crash; doubles with each consecutive crash. */
  readonly initialDelayMs: number
  /** The longest wait between attempts. */
  readonly maxDelayMs: number
  /** A life at least this long counts as stable: the crash streak starts over. */
  readonly resetAfterMs: number
  /** Consecutive crashes before the room is quarantined. */
  readonly maxConsecutiveCrashes: number
}

export const defaultSupervision: SupervisionConfig = {
  initialDelayMs: 1_000,
  maxDelayMs: 60_000,
  resetAfterMs: 5 * 60_000,
  maxConsecutiveCrashes: 5,
}

export interface SupervisionOptions {
  readonly roomId: string
  /** Where crashes and quarantines are logged. */
  readonly log: EventLog
  readonly config?: Partial<SupervisionConfig>
}

/**
 * Keep one room alive: run its program in a fresh scope, and when it crashes,
 * log it, back off and run it again - until it has crashed too many times in a
 * row, at which point it is quarantined and left stopped.
 *
 * A room that ends cleanly, or because it was interrupted (the world shutting
 * down), is not a crash and is never restarted. Each attempt owns a child scope
 * of the caller's, closed with that attempt's exit, so the room's finalizers
 * (its mind, its parts, its senses) finish before the next attempt begins.
 */
export const superviseRoom = (
  program: Effect.Effect<void, never, Scope.Scope>,
  options: SupervisionOptions,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const config = { ...defaultSupervision, ...options.config }
    const parent = yield* Effect.scope
    let crashes = 0
    let delay = config.initialDelayMs

    for (;;) {
      const startedAt = yield* Clock.currentTimeMillis
      const exit = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const attempt = yield* Scope.fork(parent)
          const exit = yield* restore(Scope.provide(attempt)(program)).pipe(Effect.exit)
          // The attempt's scope is closed with its own exit before anything
          // else happens: a restart never overlaps the last life's teardown.
          yield* Scope.close(attempt, exit)
          return exit
        }),
      )

      // A finished life - cleanly or by interrupt - is not a crash.
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return

      const lived = (yield* Clock.currentTimeMillis) - startedAt
      if (lived >= config.resetAfterMs) {
        crashes = 0
        delay = config.initialDelayMs
      }
      crashes += 1

      const quarantined = crashes >= config.maxConsecutiveCrashes
      options.log.emit({
        type: "dark.room.crashed",
        source: "world",
        data: {
          room: options.roomId,
          crashes,
          cause: Cause.pretty(exit.cause),
          retryInMs: delay,
          quarantined,
        },
      })
      if (quarantined) {
        options.log.emit({
          type: "dark.room.quarantined",
          source: "world",
          data: { room: options.roomId, crashes },
        })
        return
      }

      yield* Effect.sleep(delay)
      delay = Math.min(delay * 2, config.maxDelayMs)
    }
  })
