import { Cause, Exit, Runtime } from "effect"

/**
 * SIGINT/SIGTERM are the documented ways to stop Dark or a room, and a
 * graceful stop is not an error: map a clean interrupt to exit code 0.
 * Real failures keep their own exit codes.
 */
export const cleanInterruptTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}
