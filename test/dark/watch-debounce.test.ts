import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Stream } from "effect"
import { mkdirSync, mkdtempSync, rmSync, type FSWatcher } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeOrderStatusFeed, watchOrderStatus } from "../../src/dark/services/orders/watcher"
import { watchBursts, type WatchFactory } from "../../src/shared/watch"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

/** A real directory to watch, removed after the test. */
const scratchDir = (): { readonly dir: string; readonly remove: () => void } => {
  const dir = mkdtempSync(join(tmpdir(), "dark-watch-"))
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * A fake OS watcher: one listener per directory, fired only by the test.
 * Directories are watched one at a time - there is no recursive mode.
 */
const fakeWatch = () => {
  const listeners = new Map<string, (filename: string) => void>()
  const closed: string[] = []
  const factory: WatchFactory = (directory, listener) => {
    listeners.set(directory, (filename) => listener("change", filename))
    return {
      close: () => {
        listeners.delete(directory)
        closed.push(directory)
      },
      on: () => {},
    } as unknown as FSWatcher
  }
  return {
    factory,
    fire: (directory: string, filename = "ord_1.json") => listeners.get(directory)?.(filename),
    listening: () => [...listeners.keys()],
    closed,
  }
}

/** Watch one order directory with a fake OS watcher and count the scans it causes. */
const watchOrderScans = (directory: string) => {
  const scans = { count: 0 }
  const installed = Deferred.makeUnsafe<void>()
  let fire: ((filename: string) => void) | undefined
  const watch: WatchFactory = (_directory, listener) => {
    fire = (filename) => listener("change", filename)
    Deferred.doneUnsafe(installed, Effect.succeed(undefined))
    return { close: () => {} } as unknown as FSWatcher
  }
  const scansDuring = (filenames: readonly string[], settleMs: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const feed = yield* makeOrderStatusFeed()
        yield* watchOrderStatus({
          source: {
            listOrders: () => {
              scans.count += 1
              return []
            },
          },
          feed,
          pollEvery: 60_000,
          watchDir: directory,
          watch,
        }).pipe(Effect.forkScoped)
        yield* Deferred.await(installed)
        // Let the loop's first scan pass before counting the burst's scans.
        yield* Effect.sleep(20)
        const before = scans.count
        for (const filename of filenames) fire!(filename)
        yield* Effect.sleep(settleMs)
        return scans.count - before
      }),
    )
  return scansDuring
}

describe("fs.watch bursts are debounced and coalesced", () => {
  test("a thousand events in one burst cause at most a few scans", async () => {
    const { dir, remove } = scratchDir()
    try {
      const burst = Array.from({ length: 1_000 }, (_, index) => `ord_${index}.status.json`)
      expect(await run(watchOrderScans(dir)(burst, 300))).toBeLessThanOrEqual(2)
    } finally {
      remove()
    }
  })

  test("a single change still triggers one scan", async () => {
    const { dir, remove } = scratchDir()
    try {
      expect(await run(watchOrderScans(dir)(["ord_1.status.json"], 300))).toBe(1)
    } finally {
      remove()
    }
  })

  test("each directory is watched on its own: a change names the directory whose watcher fired", async () => {
    const { dir, remove } = scratchDir()
    try {
      const first = join(dir, "room-01", "orders")
      const second = join(dir, "room-02", "orders")
      mkdirSync(first, { recursive: true })
      mkdirSync(second, { recursive: true })
      const fake = fakeWatch()

      const changed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bursts = yield* watchBursts({ directories: () => [first, second], watch: fake.factory, debounceMs: 10 })
            yield* Effect.addFinalizer(() => Effect.sync(() => bursts.close()))
            fake.fire(second, "ord_2.status.json")
            return { changed: yield* bursts.awaitBurst(), listening: fake.listening().sort() }
          }),
        ),
      )

      expect([...changed.changed]).toEqual([second])
      expect(changed.listening).toEqual([first, second].sort())
    } finally {
      remove()
    }
  })

  test("a directory that appears later is watched on the next wait", async () => {
    const { dir, remove } = scratchDir()
    try {
      const watching = [join(dir, "room-01")]
      mkdirSync(watching[0]!, { recursive: true })
      const fake = fakeWatch()

      const changed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bursts = yield* watchBursts({ directories: () => watching, watch: fake.factory, debounceMs: 10 })
            yield* Effect.addFinalizer(() => Effect.sync(() => bursts.close()))

            // The second room is made while the loop runs.
            const later = join(dir, "room-02")
            mkdirSync(later, { recursive: true })
            watching.push(later)

            const pending = yield* bursts.awaitBurst().pipe(Effect.forkScoped)
            yield* Effect.sleep(20)
            fake.fire(later)
            return yield* Fiber.join(pending)
          }),
        ),
      )

      expect([...changed]).toEqual([join(dir, "room-02")])
    } finally {
      remove()
    }
  })

  test("a directory that cannot be watched is skipped silently; the others still run", async () => {
    const { dir, remove } = scratchDir()
    try {
      const unwatchable = join(dir, "refused")
      const watchable = join(dir, "watched")
      mkdirSync(unwatchable)
      mkdirSync(watchable)
      const fake = fakeWatch()
      const watch: WatchFactory = (directory, listener) => {
        if (directory === unwatchable) throw new Error("EPERM: not allowed")
        return fake.factory(directory, listener)
      }

      const changed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bursts = yield* watchBursts({ directories: () => [unwatchable, watchable], watch, debounceMs: 10 })
            yield* Effect.addFinalizer(() => Effect.sync(() => bursts.close()))
            fake.fire(watchable)
            return { changed: yield* bursts.awaitBurst(), listening: fake.listening() }
          }),
        ),
      )

      expect([...changed.changed]).toEqual([watchable])
      expect(changed.listening).toEqual([watchable])
    } finally {
      remove()
    }
  })

  test("a watcher error drops that watcher and the next wait retries it", async () => {
    const { dir, remove } = scratchDir()
    try {
      const errors: ((error: Error) => void)[] = []
      let installs = 0
      let fire: (() => void) | undefined
      let closed = false
      const watch: WatchFactory = (_directory, listener) => {
        installs += 1
        fire = () => listener("change", "ord_1.json")
        return {
          close: () => {
            closed = true
          },
          on: (event: string, handler: (error: Error) => void) => {
            if (event === "error") errors.push(handler)
          },
        } as unknown as FSWatcher
      }

      const changed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bursts = yield* watchBursts({ directories: () => [dir], watch, debounceMs: 10 })
            yield* Effect.addFinalizer(() => Effect.sync(() => bursts.close()))
            errors[0]!(new Error("ENOSPC: no space for watchers"))
            const pending = yield* bursts.awaitBurst().pipe(Effect.forkScoped)
            yield* Effect.sleep(20)
            const reinstalled = installs
            fire!()
            return { changed: yield* Fiber.join(pending), reinstalled }
          }),
        ),
      )

      expect(changed.reinstalled).toBe(2)
      expect(closed).toBe(true)
      expect([...changed.changed]).toEqual([dir])
    } finally {
      remove()
    }
  })

  test("a watcher that never fires costs latency, not the change: the poll still publishes", async () => {
    const { dir, remove } = scratchDir()
    try {
      const heard = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const feed = yield* makeOrderStatusFeed()
            const watch: WatchFactory = () => ({ close: () => {}, on: () => {} }) as unknown as FSWatcher
            yield* watchOrderStatus({
              source: {
                listOrders: () => [
                  { order: { id: "ord_1" }, status: { status: "accepted" as const }, cancelled: false },
                ],
              },
              feed,
              pollEvery: 10,
              watchDir: dir,
              watch,
            }).pipe(Effect.forkScoped)
            return yield* feed.changes.pipe(Stream.take(1), Stream.runCollect)
          }),
        ),
      )

      expect([...heard]).toEqual([{ orderId: "ord_1", status: "accepted" }])
    } finally {
      remove()
    }
  })
})
