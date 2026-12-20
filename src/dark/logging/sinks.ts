import { writeSync } from "node:fs"
import type { LogSink } from "./event-log"
import { makeFileWriter, type FileWriterOptions } from "./file-writer"

/** A file sink with its buffer in hand: the boot layer owns flushing and closing it. */
export interface FileSink extends LogSink {
  readonly flush: () => Promise<void>
  readonly flushSync: () => void
  readonly close: () => Promise<void>
}

/**
 * Structured JSONL goes to a file through one buffered writer per file: a
 * logging call only appends to memory, a timer pushes bounded slices to disk,
 * and the shutdown finalizer drains it synchronously so the last events - the
 * ones that matter when the daemon stops - are never lost. Rotation by size
 * and date keeps the disk bounded.
 */
export const fileSink = (path: string, options: FileWriterOptions = {}): FileSink => makeFileWriter(path, options)

/** The readable tail goes to stderr, synchronously: it is a terminal, not a file. */
export const stderrSink: LogSink = {
  write: (chunk) => void writeSync(2, chunk),
}

/** Prefix every non-empty line in a tail chunk with `[label] ` for unified multi-fiber logs. */
export const prefixedSink = (label: string, sink: LogSink): LogSink => {
  const tag = `[${label}] `
  return {
    write: (chunk) => {
      const endsWithNewline = chunk.endsWith("\n")
      const body = endsWithNewline ? chunk.slice(0, -1) : chunk
      const prefixed = body
        .split("\n")
        .map((line) => (line.length === 0 ? line : `${tag}${line}`))
        .join("\n")
      sink.write(endsWithNewline ? `${prefixed}\n` : prefixed)
    },
  }
}
