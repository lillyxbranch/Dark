/**
 * The single event vocabulary of the harness.
 *
 * Everything the harness emits becomes one `VigilEvent`. The JSONL log and
 * the readable tail are two renderings of the same value, so they can never
 * disagree about what happened.
 */

/** Who the event came from. */
export type EventSource = "vigil" | "world"

/**
 * Where an event happened: the room's life it belongs to, the tick in
 * progress, the boot that started it, and the trace tying the whole boot
 * together. The event log's context stamps it on every event, so no call site
 * has to remember to pass it.
 */
export interface EventEnvelope {
  /** The room whose life emitted it. */
  readonly room?: string
  /** The tick (lived beat) it belongs to. */
  readonly tick?: number
  /** Which waking of the room this is. */
  readonly boot?: number
  /** One id per boot, correlating its events with its model calls. */
  readonly traceId?: string
}

/** An event before the log stamps it with a timestamp and its envelope. */
export interface VigilEventInput {
  readonly type: string
  readonly source: EventSource
  readonly data?: Readonly<Record<string, unknown>>
  /** Envelope fields for this event alone; the log's context supplies the rest. */
  readonly envelope?: EventEnvelope
}

/** A stamped event, exactly as it is written to the log. */
export interface VigilEvent {
  readonly ts: string
  readonly type: string
  readonly source: EventSource
  readonly data: Readonly<Record<string, unknown>>
  /** Where it happened; absent only when the log carries no context at all. */
  readonly envelope?: EventEnvelope
}
