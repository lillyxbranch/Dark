import { Effect, Option, Queue } from "effect"
import { existsSync, watch, type FSWatcher } from "node:fs"
import { dirname, join } from "node:path"

/**
 * Watching a directory for changes: `fs.watch` reports one event per touched
 * file, and a single write can report several. Bursts are noise, not news, so
 * events are debounced per directory and only a settled burst wakes the loop.
 */

/** How long a directory must stay quiet before its burst counts as settled. */
export const WATCH_DEBOUNCE_MS = 100

/** An `fs.watch` listener, as Node delivers it. */
export type WatchListener = (eventType: string, filename: string | Buffer | null) => void

/** The operating system's directory watcher; tests supply a fake. */
export type WatchFactory = (
  directory: string,
  listener: WatchListener,
  options?: { readonly recursive?: boolean },
) => FSWatcher

export interface WatchBurstsOptions {
  /** The directory to watch. May be created later; watching starts when it exists. */
  readonly directory: string
  /** Watch subdirectories too (e.g. every room under a rooms root). */
  readonly recursive?: boolean
  /** The OS watcher; defaults to `node:fs` watch. */
  readonly watch?: WatchFactory
  /** Quiet time before a directory's burst settles; defaults to `WATCH_DEBOUNCE_MS`. */
  readonly debounceMs?: number
}

/**
 * A live directory watch: `awaitBurst` resolves once per settled group of
 * changes with the directories that changed, coalesced, and `close` releases
 * the watcher and any pending quiet timers.
 */
export interface WatchBursts {
  readonly awaitBurst: () => Effect.Effect<ReadonlySet<string>>
  readonly close: () => void
}

/** The directory an `fs.watch` event belongs to, relative to the watched root. */
const changedDirectory = (root: string, filename: string | null): string =>
  filename === null ? root : join(root, dirname(filename))

/**
 * Watch `directory` and coalesce its events by directory: each directory gets
 * one quiet timer, reset by every event in it, and a settled directory is
 * queued for the next scan. A thousand events in one burst are one scan.
 */
export const watchBursts = (options: WatchBurstsOptions): Effect.Effect<WatchBursts> =>
  Effect.gen(function* () {
    const settled = yield* Queue.unbounded<string>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const debounceMs = options.debounceMs ?? WATCH_DEBOUNCE_MS
    let watcher: FSWatcher | undefined

    const notify = (directory: string) => {
      const pending = timers.get(directory)
      if (pending !== undefined) clearTimeout(pending)
      const timer = setTimeout(() => {
        timers.delete(directory)
        Queue.offerUnsafe(settled, directory)
      }, debounceMs)
      ;(timer as { unref?: () => void }).unref?.()
      timers.set(directory, timer)
    }

    const ensureWatcher = () => {
      if (watcher !== undefined || !existsSync(options.directory)) return
      try {
        watcher = (options.watch ?? watch)(
          options.directory,
          (_event, filename) => {
            notify(changedDirectory(options.directory, typeof filename === "string" ? filename : null))
          },
          options.recursive === true ? { recursive: true } : {},
        )
      } catch {
        watcher = undefined
      }
    }

    const awaitBurst = (): Effect.Effect<ReadonlySet<string>> =>
      Effect.gen(function* () {
        ensureWatcher()
        const first = yield* Queue.take(settled)
        const directories = new Set<string>([first])
        // Everything already settled is one scan, not one scan per directory.
        while (true) {
          const next = yield* Queue.poll(settled)
          if (Option.isNone(next)) return directories
          directories.add(next.value)
        }
      })

    const close = () => {
      watcher?.close()
      watcher = undefined
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }

    return { awaitBurst, close }
  })
