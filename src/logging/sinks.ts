import { appendFileSync, writeSync } from "node:fs"
import type { LogSink } from "./event-log"

/**
 * Log sinks write synchronously: the daemon may be interrupted at any moment
 * (SIGINT), and a buffered stream would lose the last events - exactly the ones
 * that matter during shutdown.
 */

/** Structured JSONL goes to a file: the readable tail owns the terminal. */
export const fileSink = (path: string): LogSink => ({
  write: (chunk) => appendFileSync(path, chunk),
})

/** The readable tail goes to stderr, keeping stdout free. */
export const stderrSink: LogSink = {
  write: (chunk) => void writeSync(2, chunk),
}
