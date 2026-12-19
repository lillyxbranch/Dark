/**
 * The single event vocabulary of the harness.
 *
 * Everything Vigil or the embedded host emits becomes one `VigilEvent`.
 * The JSONL log and the readable tail are two renderings of the same value,
 * so they can never disagree about what happened.
 */

/** Who the event came from. */
export type EventSource = "vigil" | "opencode" | "host"

/** An event before the log stamps it with a timestamp. */
export interface VigilEventInput {
  readonly type: string
  readonly source: EventSource
  readonly data?: Readonly<Record<string, unknown>>
}

/** A stamped event, exactly as it is written to the log. */
export interface VigilEvent {
  readonly ts: string
  readonly type: string
  readonly source: EventSource
  readonly data: Readonly<Record<string, unknown>>
}
