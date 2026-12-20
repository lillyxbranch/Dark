import { appendFileSync, existsSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { padNumber } from "../../shared/text"

/**
 * A buffered log-file writer.
 *
 * `write` only appends to memory, so a logging caller never waits on the disk.
 * The buffer is pushed out in bounded slices on a timer, and can be drained on
 * demand - synchronously for the shutdown/signal path, where awaiting is not
 * an option. Because every slice is written by the same single-threaded drain,
 * chunks reach the file in exactly the order they were logged.
 */
export interface BufferedWriter {
  readonly write: (chunk: string) => void
  /** Push everything buffered to disk now. */
  readonly flush: () => Promise<void>
  /** Emergency drain for shutdown and signal handlers that cannot await. */
  readonly flushSync: () => void
  /** Flush, stop the timer and release the writer. Later writes go straight to disk. */
  readonly close: () => Promise<void>
}

export interface FileWriterOptions {
  /** How often the buffer is pushed to disk, in milliseconds. */
  readonly flushIntervalMs?: number
  /** Rotate once a file holds this many bytes. */
  readonly maxBytes?: number
  /** How many rotated files to keep; older ones are deleted. */
  readonly keep?: number
  /** Bytes written per scheduled slice: bounds how long one tick blocks. */
  readonly sliceBytes?: number
  /** Injected clock for date rotation and tests. */
  readonly now?: () => Date
  /** Low-level write seam: tests use it to simulate a slow or failing disk. */
  readonly append?: (path: string, chunk: string) => void
}

export const DEFAULT_FLUSH_INTERVAL_MS = 250
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024
export const DEFAULT_KEEP = 5
export const DEFAULT_SLICE_BYTES = 64 * 1024

/** What one drain slice achieved. */
type Drain = "drained" | "more" | "failed"

/** The local calendar day, used to rotate at midnight. */
const localDay = (date: Date): string =>
  `${date.getFullYear()}-${padNumber(date.getMonth() + 1)}-${padNumber(date.getDate())}`

/** A filename-safe timestamp: sortable and unique to the millisecond. */
const stamp = (date: Date): string =>
  `${date.getFullYear()}-${padNumber(date.getMonth() + 1)}-${padNumber(date.getDate())}T${padNumber(date.getHours())}-${padNumber(date.getMinutes())}-${padNumber(date.getSeconds())}-${padNumber(date.getMilliseconds(), 3)}`

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const makeFileWriter = (path: string, options: FileWriterOptions = {}): BufferedWriter => {
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const keep = options.keep ?? DEFAULT_KEEP
  const sliceBytes = options.sliceBytes ?? DEFAULT_SLICE_BYTES
  const now = options.now ?? (() => new Date())
  const append = options.append ?? ((file: string, chunk: string) => appendFileSync(file, chunk))

  const directory = dirname(path)
  const name = basename(path)
  const dot = name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ""
  const rotatedPattern = new RegExp(
    `^${escapeRegExp(stem)}\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}(-\\d+)?${escapeRegExp(extension)}$`,
  )

  let pending: string[] = []
  let pendingChars = 0
  let fileBytes = existsSync(path) ? statSync(path).size : 0
  let fileDay = localDay(now())
  let closed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let scheduled: ReturnType<typeof setTimeout> | undefined
  let reportedError = false

  /** Surface a broken disk once; the events stay buffered and are retried. */
  const report = (error: unknown): void => {
    if (reportedError) return
    reportedError = true
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`[logging] could not append to ${path}: ${message}\n`)
  }

  /** Delete rotated files beyond the retention bound, oldest first. */
  const prune = (): void => {
    let entries: string[]
    try {
      entries = readdirSync(directory)
    } catch {
      return
    }
    const rotated = entries.filter((entry) => rotatedPattern.test(entry)).sort()
    for (const entry of rotated.slice(0, Math.max(0, rotated.length - keep))) {
      try {
        unlinkSync(join(directory, entry))
      } catch {
        // Another process may have taken it; retention is best effort.
      }
    }
  }

  /** A free rotated name for the current instant. */
  const rotatedName = (): string => {
    const base = `${stem}.${stamp(now())}`
    for (let sequence = 0; ; sequence++) {
      const candidate = `${base}${sequence === 0 ? "" : `-${sequence}`}${extension}`
      if (!existsSync(join(directory, candidate))) return candidate
    }
  }

  /** Move the live file aside; the next slice starts a fresh one. */
  const rotate = (): void => {
    if (fileBytes > 0 && existsSync(path)) renameSync(path, join(directory, rotatedName()))
    fileBytes = 0
    fileDay = localDay(now())
    prune()
  }

  /**
   * Write at most `sliceBytes` of the buffer, cutting at the rotation
   * threshold so every file stays whole. Runs synchronously by design: the
   * slices are spread over the event loop, and a synchronous drain can never
   * race an emergency flush.
   */
  const drainSlice = (): Drain => {
    if (pending.length === 0) return "drained"
    const day = localDay(now())
    try {
      if (fileBytes > 0 && (day !== fileDay || fileBytes >= maxBytes)) rotate()
      else fileDay = day

      let count = 0
      let bytes = 0
      for (;;) {
        count = 0
        bytes = 0
        while (count < pending.length && bytes < sliceBytes) {
          const chunkBytes = Buffer.byteLength(pending[count] as string)
          if (fileBytes + bytes > 0 && fileBytes + bytes + chunkBytes > maxBytes) break
          bytes += chunkBytes
          count++
        }
        if (count > 0 || fileBytes === 0) break
        // The next event does not fit in what is left of this file.
        rotate()
      }
      if (count === 0) {
        // A single event larger than a whole file is still written whole.
        count = 1
        bytes = Buffer.byteLength(pending[0] as string)
      }

      const batch = pending.slice(0, count).join("")
      append(path, batch)
      pending = pending.slice(count)
      pendingChars -= batch.length
      fileBytes += bytes
      return pending.length === 0 ? "drained" : "more"
    } catch (error) {
      report(error)
      return "failed"
    }
  }

  /** Drain one slice on the next turn of the event loop, then keep going. */
  const schedule = (): void => {
    if (closed || scheduled !== undefined) return
    scheduled = setTimeout(() => {
      scheduled = undefined
      if (drainSlice() === "more") schedule()
    }, 0)
    scheduled.unref?.()
  }

  const flushSync = (): void => {
    while (drainSlice() === "more") {
      // One slice at a time; the buffer shrinks every pass.
    }
  }

  // Clean up leftovers from a retention setting that has since shrunk.
  prune()
  timer = setInterval(() => {
    drainSlice()
  }, flushIntervalMs)
  timer.unref?.()

  return {
    write: (chunk) => {
      if (closed) {
        // Nothing can stop a late shutdown line: write it through directly.
        append(path, chunk)
        return
      }
      pending.push(chunk)
      pendingChars += chunk.length
      if (pendingChars >= sliceBytes) schedule()
    },
    flush: async () => flushSync(),
    flushSync,
    close: async () => {
      if (closed) return
      closed = true
      if (timer !== undefined) clearInterval(timer)
      if (scheduled !== undefined) clearTimeout(scheduled)
      flushSync()
    },
  }
}
