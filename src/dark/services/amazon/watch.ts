import { Effect } from "effect"
import { existsSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileAmazonWorld } from "../../../vigil/body/computer/apps/amazon"
import type { Decide } from "../../../vigil/mind/subconscious"
import type { ReasoningEffort } from "../../../vigil/mind/tick/ports"
import { watchBursts, type WatchFactory } from "../../../shared/watch"
import { processOrder, type AmazonEvent, type ProcessResult } from "./build"

export interface WatchAmazonOptions {
  readonly worldDir: string
  /**
   * The room's data root when `--data` moved it outside the world. Only a
   * single-room world can have one; each sweep still masks the room's own
   * directory by default.
   */
  readonly dataDir?: string
  readonly generate: (prompt: string, options?: { readonly effort?: ReasoningEffort }) => Effect.Effect<string, unknown>
  readonly decide?: Decide
  readonly pollEvery?: number
  readonly once?: boolean
  readonly onEvent?: (event: AmazonEvent) => void
  /** The operating system's directory watcher; tests supply a fake. */
  readonly watch?: WatchFactory
}

/** Discover all room directories under `<worldDir>/rooms/`. */
export const listRoomDirs = (worldDir: string): readonly string[] => {
  const roomsRoot = join(worldDir, "rooms")
  if (!existsSync(roomsRoot)) return []
  try {
    return readdirSync(roomsRoot)
      .filter((name) => {
        try {
          return statSync(join(roomsRoot, name)).isDirectory()
        } catch {
          return false
        }
      })
      .sort()
  } catch {
    return []
  }
}

/** How many orders a single sweep processes at once. */
export const ORDER_SWEEP_CONCURRENCY = 4

/**
 * Process all pending orders across every room in `<worldDir>/rooms/`, four at
 * a time. Each order still runs through `processOrder`, so it keeps its own
 * per-order lock and its own staging directory; a slow order only ever holds
 * one of the four slots, never the whole sweep.
 */
export const sweepWorldOrders = (options: WatchAmazonOptions): Effect.Effect<readonly ProcessResult[]> =>
  Effect.gen(function* () {
    const pending = listRoomDirs(options.worldDir).flatMap((roomId) => {
      const roomDir = join(options.worldDir, "rooms", roomId)
      const ordersDir = join(roomDir, "orders")
      const inventoryDir = join(roomDir, "inventory")
      // The room's mind lives beside it unless `--data` moved it elsewhere;
      // either way verification masks it along with the world.
      const dataDir = options.dataDir ?? roomDir
      return fileAmazonWorld({ ordersDir, inventoryDir })
        .listOrders()
        .map((entry) => ({ entry, ordersDir, inventoryDir, dataDir }))
    })
    const results = yield* Effect.forEach(
      pending,
      ({ entry, ordersDir, inventoryDir, dataDir }) =>
        processOrder(entry, {
          ordersDir,
          inventoryDir,
          worldDir: options.worldDir,
          dataDir,
          generate: options.generate,
          ...(options.decide === undefined ? {} : { decide: options.decide }),
          ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
        }),
      { concurrency: ORDER_SWEEP_CONCURRENCY },
    )
    return results.filter((result) => result.status !== "skipped")
  })

/**
 * Watch every room's orders directory for new Amazon orders and fulfill them
 * using Snap (admissibility) + Savant (single-file codegen & isolated
 * verification). Polling every `pollEvery` is the source of truth; `fs.watch`
 * only shortens the wait - bursts are debounced and coalesced per directory,
 * and a directory (or platform) without a working watcher just polls.
 */
export const watchAmazon = (options: WatchAmazonOptions): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (options.once === true) {
      yield* sweepWorldOrders(options)
      return
    }

    const bursts = yield* watchBursts({
      // One watcher per room's orders directory: fs.watch has no portable
      // recursive mode, so the rooms root cannot be watched as one tree.
      directories: () =>
        listRoomDirs(options.worldDir).map((roomId) => join(options.worldDir, "rooms", roomId, "orders")),
      ...(options.watch === undefined ? {} : { watch: options.watch }),
    })

    yield* Effect.forever(
      Effect.gen(function* () {
        yield* sweepWorldOrders(options)
        yield* Effect.raceFirst(Effect.sleep(options.pollEvery ?? 3_000), bursts.awaitBurst())
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => bursts.close())))
  })
