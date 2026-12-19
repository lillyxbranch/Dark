import { writeSync } from "node:fs"
import type { LogSink } from "./event-log"

/**
 * Log sinks write synchronously to the file descriptors: the daemon may be
 * interrupted at any moment (SIGINT), and a buffered stream would lose the
 * last events - exactly the ones that matter during shutdown.
 */

/** Structured JSONL goes to stdout so tools can parse the stream. */
export const stdoutSink: LogSink = {
  write: (chunk) => void writeSync(1, chunk),
}

/** The readable tail goes to stderr, keeping stdout pure JSONL. */
export const stderrSink: LogSink = {
  write: (chunk) => void writeSync(2, chunk),
}
