import type { VigilEvent, VigilEventInput } from "./event"
import { renderJsonl, renderTail } from "./render"

/**
 * A place log lines can go: stdout, stderr, or a buffer in a test.
 *
 * Buffered sinks add the lifecycle they need; synchronous ones (the stderr
 * tail) leave it out, so a flush is always optional.
 */
export interface LogSink {
  readonly write: (chunk: string) => void
  /** Push buffered chunks to their destination now. */
  readonly flush?: () => Promise<void>
  /** Drain without awaiting - the shutdown and signal path. */
  readonly flushSync?: () => void
  /** Flush and release the sink's resources (timers, handles). */
  readonly close?: () => Promise<void>
}

/**
 * The harness event log. Every event is handed to both views at once:
 * machine-readable JSONL and the readable tail.
 */
export interface EventLog {
  readonly emit: (input: VigilEventInput) => void
  /** Push every buffered event to its sinks. */
  readonly flush: () => Promise<void>
  /** Emergency drain for shutdown: no event is left in memory. */
  readonly flushSync: () => void
}

export interface EventLogOptions {
  readonly jsonl: LogSink
  readonly tail: LogSink
  /** Force color on or off for the readable tail; detected from the terminal by default. */
  readonly color?: boolean
  /** Injected clock so tests get deterministic timestamps. */
  readonly now?: () => Date
}

export const makeEventLog = (options: EventLogOptions): EventLog => {
  const now = options.now ?? (() => new Date())
  return {
    emit: (input) => {
      const event: VigilEvent = {
        ts: now().toISOString(),
        type: input.type,
        source: input.source,
        data: input.data ?? {},
      }
      options.jsonl.write(renderJsonl(event))
      options.tail.write(renderTail(event, { color: options.color }))
    },
    flush: async () => {
      await options.jsonl.flush?.()
      await options.tail.flush?.()
    },
    flushSync: () => {
      options.jsonl.flushSync?.()
      options.tail.flushSync?.()
    },
  }
}
