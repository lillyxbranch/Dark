import { Effect, Option, Queue } from "effect"
import { existsSync, watch, type FSWatcher } from "node:fs"

/**
 * Watching directories for changes: `fs.watch` reports one event per touched
 * file, and a single write can report several. Bursts are noise, not news, so
 * events are debounced per directory and only a settled burst wakes the loop.
 *
 * Each directory gets its own watcher - `fs.watch` has no portable recursive
 * mode - and watching is only an accelerator: the caller keeps polling on its
 * own interval, so a platform or a directory without a working watcher loses
 * latency, never work.
 */

/** How long a directory must stay quiet before its burst counts as settled. */
export const WATCH_DEBOUNCE_MS = 100

/** An `fs.watch` listener, as Node delivers it. */
export type WatchListener = (eventType: string, filename: string | Buffer | null) => void

/** The operating system's directory watcher; tests supply a fake. */
export type WatchFactory = (directory: string, listener: WatchListener) => FSWatcher

export interface WatchBurstsOptions {
  /** The directories to watch. Re-read on every wait, so new ones are picked up. */
  readonly directories: () => readonly string[]
  /** The OS watcher; defaults to `node:fs` watch. */
  readonly watch?: WatchFactory
  /** Quiet time before a directory's burst settles; defaults to `WATCH_DEBOUNCE_MS`. */
  readonly debounceMs?: number
}

/**
 * A live directory watch: `awaitBurst` resolves once per settled group of
 * changes with the directories that changed, coalesced, and `close` releases
 * every watcher and pending quiet timer.
 */
export interface WatchBursts {
  readonly awaitBurst: () => Effect.Effect<ReadonlySet<string>>
  readonly close: () => void
}

/**
 * Watch `directories` and coalesce their events by directory: each directory
 * gets one quiet timer, reset by every event in it, and a settled directory is
 * queued for the next scan. A thousand events in one burst are one scan.
 */
export const watchBursts = (options: WatchBurstsOptions): Effect.Effect<WatchBursts> =>
  Effect.gen(function* () {
    const settled = yield* Queue.unbounded<string>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const watchers = new Map<string, FSWatcher>()
    const debounceMs = options.debounceMs ?? WATCH_DEBOUNCE_MS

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

    const stopWatching = (directory: string) => {
      const watcher = watchers.get(directory)
      if (watcher === undefined) return
      watchers.delete(directory)
      try {
        watcher.close()
      } catch {
        // A watcher that cannot close cleanly is already gone.
      }
    }

    // One watcher per directory, kept in step with the directories that exist
    // now: a room made later is watched on the next pass. A directory that
    // refuses a watcher is simply not watched - the caller's poll still sees it.
    const syncWatchers = () => {
      const wanted = new Set(options.directories())
      for (const directory of [...watchers.keys()]) {
        if (!wanted.has(directory)) stopWatching(directory)
      }
      for (const directory of wanted) {
        if (watchers.has(directory) || !existsSync(directory)) continue
        try {
          const watcher = (options.watch ?? watch)(directory, () => notify(directory))
          watchers.set(directory, watcher)
          // An async error (ENOSPC, EPERM, a vanished inode) must never crash
          // the loop: drop the watcher and let the next pass try again.
          watcher.on?.("error", () => stopWatching(directory))
        } catch {
          // No watcher here; polling covers it.
        }
      }
    }

    const awaitBurst = (): Effect.Effect<ReadonlySet<string>> =>
      Effect.gen(function* () {
        syncWatchers()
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
      for (const directory of [...watchers.keys()]) stopWatching(directory)
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }

    // Watch what exists already, so a change between creation and the first
    // wait is not missed.
    syncWatchers()
    return { awaitBurst, close }
  })
