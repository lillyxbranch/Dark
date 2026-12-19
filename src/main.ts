import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime } from "effect"
import { boot } from "./boot"
import { makeEventLog } from "./logging/event-log"
import { stderrSink, stdoutSink } from "./logging/sinks"

/**
 * SIGINT is the documented way to stop the daemon, and a graceful stop is not
 * an error: map interruption to exit code 0. Real failures keep their codes.
 */
const cleanInterruptTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}

/**
 * The daemon: boot the embedded host, then live until interrupted.
 *
 * `BunRuntime.runMain` turns SIGINT into interruption of this fiber, which
 * closes the scope: the plugin's event subscription is interrupted, its
 * finalizer logs the farewell, and the host is released. No dangling fibers.
 */
export const main = Effect.scoped(
  Effect.gen(function* () {
    const log = makeEventLog({ jsonl: stdoutSink, tail: stderrSink })
    yield* boot({ log, directory: process.cwd() })
    yield* Effect.never
  }),
)

if (import.meta.main) {
  BunRuntime.runMain({ teardown: cleanInterruptTeardown })(main)
}
