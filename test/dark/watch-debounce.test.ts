import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { mkdtempSync, rmSync, type FSWatcher } from "node:fs"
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
 * Watch one order directory with a fake OS watcher: the test fires events
 * itself and counts how many times the watcher loop scans the orders.
 */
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

  test("a recursive event is attributed to the directory it touched, not the root", async () => {
    const { dir, remove } = scratchDir()
    try {
      const installed = Deferred.makeUnsafe<void>()
      let fire: ((filename: string) => void) | undefined
      const watch: WatchFactory = (_directory, listener) => {
        fire = (filename) => listener("change", filename)
        Deferred.doneUnsafe(installed, Effect.succeed(undefined))
        return { close: () => {} } as unknown as FSWatcher
      }
      const changed = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const bursts = yield* watchBursts({
              directory: dir,
              recursive: true,
              watch,
              debounceMs: 10,
            })
            yield* Effect.addFinalizer(() => Effect.sync(() => bursts.close()))
            const pending = yield* bursts.awaitBurst().pipe(Effect.forkScoped)
            yield* Deferred.await(installed)
            fire!("room-07/orders/ord_1.json")
            return yield* Fiber.join(pending)
          }),
        ),
      )
      expect([...changed]).toEqual([join(dir, "room-07", "orders")])
    } finally {
      remove()
    }
  })
})
