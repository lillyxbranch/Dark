import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime } from "effect"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { makeSavant } from "../../providers/subq/savant"
import { makeSnap } from "../../providers/subq/snap"
import { DEFAULT_ROOM_ID, defaultDataDir, type DarkOptions } from "../cli/options"
import { makeEventLog } from "../logging/event-log"
import { fileSink, prefixedSink, stderrSink } from "../logging/sinks"
import { prepareRoom } from "../rooms/layout"
import { listRoomDirs, watchAmazon } from "../services/amazon/watch"
import { makeChatHub } from "../services/chat/bus"
import { roomMain } from "./room"

const cleanInterruptTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}

/** Decide which room IDs Dark should boot given CLI options and existing `world/rooms/`. */
export const resolveBootRooms = (options: DarkOptions, worldDir: string): readonly string[] => {
  if (options.onlyAmazon) return []
  if (options.rooms.length > 0) return options.rooms
  const existing = listRoomDirs(worldDir)
  return existing.length > 0 ? existing : [DEFAULT_ROOM_ID]
}

/**
 * Boot the Dark world:
 * - Opens `<world>/logs/dark.jsonl` and emits `dark.boot` / `dark.shutdown`.
 * - Creates the shared live ChatHub for all rooms in this world.
 * - Starts the Amazon fulfillment service fiber (unless `--no-amazon`).
 * - Boots each Vigil room fiber concurrently under `<world>/rooms/<id>/`.
 */
export const darkMain = (options: DarkOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worldDir = resolve(process.cwd(), options.worldDir)
      const logsDir = join(worldDir, "logs")
      mkdirSync(logsDir, { recursive: true })
      const worldLogPath = join(logsDir, "dark.jsonl")

      const worldLog = makeEventLog({
        jsonl: fileSink(worldLogPath),
        tail: prefixedSink("dark", stderrSink),
      })

      const roomIds = resolveBootRooms(options, worldDir)

      yield* Effect.addFinalizer(() =>
        Effect.sync(() =>
          worldLog.emit({ type: "dark.shutdown", source: "world", data: { world: worldDir, rooms: roomIds } }),
        ),
      )

      yield* Effect.sync(() =>
        worldLog.emit({
          type: "dark.boot",
          source: "world",
          data: { world: worldDir, rooms: roomIds, amazon: options.amazon, pid: process.pid },
        }),
      )

      if (options.amazon) {
        const amazonLog = makeEventLog({
          jsonl: fileSink(worldLogPath),
          tail: prefixedSink("amazon", stderrSink),
        })
        const savant = makeSavant({ metadata: () => ({ role: "amazon" }) })
        const snap = makeSnap({ metadata: () => ({ role: "amazon" }) })

        yield* Effect.sync(() =>
          amazonLog.emit({ type: "amazon.ready", source: "world", data: { world: worldDir, once: options.once } }),
        )

        const amazonFiber = watchAmazon({
          worldDir,
          once: options.once,
          decide: snap,
          generate: (prompt, opts) => savant.generate(prompt, opts),
          onEvent: (event) => amazonLog.emit({ type: event.type, source: "world", data: { ...event } }),
        })

        if (options.onlyAmazon && options.once) {
          yield* amazonFiber
          return
        }
        yield* Effect.forkScoped(amazonFiber)
      }

      if (roomIds.length > 0) {
        const hub = yield* makeChatHub({
          onDrop: ({ to, message }) =>
            worldLog.emit({
              type: "chat.drop",
              source: "world",
              data: { to, from: message.from, text: message.text },
            }),
        })
        const multiRoom = roomIds.length > 1
        for (const roomId of roomIds) {
          const dataDir =
            roomIds.length === 1 && options.dataDir !== undefined
              ? resolve(process.cwd(), options.dataDir)
              : resolve(process.cwd(), defaultDataDir(roomId, worldDir))
          const layout = prepareRoom(
            {
              roomId,
              worldDir,
              dataDir,
              capacity: options.capacity,
            },
            process.cwd(),
          )
          yield* Effect.forkScoped(
            roomMain(layout, options.notes, {
              hub,
              tail: prefixedSink(roomId, stderrSink),
              ...(multiRoom ? { chatName: roomId } : {}),
            }),
          )
        }
      }

      yield* Effect.never
    }),
  )

/** Run the Dark world as the process's main effect. */
export const runDark = (options: DarkOptions): void => {
  BunRuntime.runMain({ teardown: cleanInterruptTeardown })(darkMain(options))
}
