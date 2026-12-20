import type { LogSink } from "../../src/runtime/logging/event-log"

export interface MemorySink extends LogSink {
  /** Every chunk written, joined. */
  readonly text: () => string
  /** Non-empty lines written so far. */
  readonly lines: () => readonly string[]
}

/** An in-memory log sink: the test double for stdout/stderr. */
export const memorySink = (): MemorySink => {
  const chunks: string[] = []
  return {
    write: (chunk) => {
      chunks.push(chunk)
    },
    text: () => chunks.join(""),
    lines: () =>
      chunks
        .join("")
        .split("\n")
        .filter((line) => line.length > 0),
  }
}
