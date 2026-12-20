import { Effect, Queue } from "effect"
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs"
import { join } from "node:path"
import { fileAmazonWorld } from "../../../vigil/body/computer/apps/amazon"
import type { Decide } from "../../../vigil/mind/subconscious"
import type { ReasoningEffort } from "../../../vigil/mind/tick/ports"
import { processOrder, type AmazonEvent, type ProcessResult } from "./build"

export interface WatchAmazonOptions {
  readonly worldDir: string
  readonly generate: (prompt: string, options?: { readonly effort?: ReasoningEffort }) => Effect.Effect<string, unknown>
  readonly decide?: Decide
  readonly pollEvery?: number
  readonly once?: boolean
  readonly onEvent?: (event: AmazonEvent) => void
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

/** Process all pending orders across every room in `<worldDir>/rooms/`. */
export const sweepWorldOrders = (options: WatchAmazonOptions): Effect.Effect<readonly ProcessResult[]> =>
  Effect.gen(function* () {
    const results: ProcessResult[] = []
    for (const roomId of listRoomDirs(options.worldDir)) {
      const roomDir = join(options.worldDir, "rooms", roomId)
      const ordersDir = join(roomDir, "orders")
      const inventoryDir = join(roomDir, "inventory")
      const amazon = fileAmazonWorld({ ordersDir, inventoryDir })
      for (const entry of amazon.listOrders()) {
        const result = yield* processOrder(entry, {
          ordersDir,
          inventoryDir,
          worldDir: options.worldDir,
          generate: options.generate,
          ...(options.decide === undefined ? {} : { decide: options.decide }),
          ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
        })
        if (result.status !== "skipped") results.push(result)
      }
    }
    return results
  })

/**
 * Watch `<worldDir>/rooms/` for new Amazon orders and fulfill them using
 * Snap (admissibility) + Savant (single-file codegen & isolated verification).
 */
export const watchAmazon = (options: WatchAmazonOptions): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (options.once === true) {
      yield* sweepWorldOrders(options)
      return
    }

    const signal = yield* Queue.dropping<void>(1)
    let watcher: FSWatcher | undefined
    const ensureWatcher = () => {
      const roomsRoot = join(options.worldDir, "rooms")
      if (watcher !== undefined || !existsSync(roomsRoot)) return
      try {
        watcher = watch(roomsRoot, { recursive: true }, () => {
          Queue.offerUnsafe(signal, undefined)
        })
      } catch {
        watcher = undefined
      }
    }

    yield* Effect.forever(
      Effect.gen(function* () {
        ensureWatcher()
        yield* sweepWorldOrders(options)
        yield* Effect.raceFirst(Effect.sleep(options.pollEvery ?? 3_000), Queue.take(signal))
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          watcher?.close()
          watcher = undefined
        }),
      ),
    )
  })
