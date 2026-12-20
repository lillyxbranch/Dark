import type { EventEnvelope, VigilEvent, VigilEventInput } from "./event"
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
  /**
   * Move the envelope stamped on every following event. Fields given take
   * effect, fields omitted keep what the log already carried, so a caller can
   * advance the tick without restating the room.
   */
  readonly setContext: (context: EventEnvelope) => void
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
  /** The envelope every event starts out stamped with: room, tick, boot, trace. */
  readonly context?: EventEnvelope
}

/** Merge a context over another, ignoring the fields it does not name. */
const merged = (base: EventEnvelope, next: EventEnvelope): EventEnvelope => ({
  ...base,
  ...(next.room === undefined ? {} : { room: next.room }),
  ...(next.tick === undefined ? {} : { tick: next.tick }),
  ...(next.boot === undefined ? {} : { boot: next.boot }),
  ...(next.traceId === undefined ? {} : { traceId: next.traceId }),
})

export const makeEventLog = (options: EventLogOptions): EventLog => {
  const now = options.now ?? (() => new Date())
  let context: EventEnvelope = options.context ?? {}
  return {
    emit: (input) => {
      const envelope = merged(context, input.envelope ?? {})
      const event: VigilEvent = {
        ts: now().toISOString(),
        type: input.type,
        source: input.source,
        data: input.data ?? {},
        ...(Object.keys(envelope).length === 0 ? {} : { envelope }),
      }
      options.jsonl.write(renderJsonl(event))
      options.tail.write(renderTail(event, { color: options.color }))
    },
    setContext: (next) => {
      context = merged(context, next)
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
