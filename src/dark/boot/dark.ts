import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime, Scope } from "effect"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import type { ProviderCall } from "../../providers/subq/http"
import { makeSavant } from "../../providers/subq/savant"
import { makeSnap } from "../../providers/subq/snap"
import { DEFAULT_ROOM_ID, defaultDataDir, type DarkOptions } from "../cli/options"
import { makeEventLog } from "../logging/event-log"
import { fileSink, prefixedSink, stderrSink } from "../logging/sinks"
import { prepareRoom, type RoomLayout } from "../rooms/layout"
import { listRoomDirs, watchAmazon } from "../services/amazon/watch"
import { makeChatHub } from "../services/chat/bus"
import { roomLife, type RoomRuntimeOptions } from "./room"
import { superviseRoom, type SupervisionConfig } from "./supervisor"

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

/** How one room's life is started; production uses `roomLife`. */
export type RoomProgram = (
  layout: RoomLayout,
  runtime: RoomRuntimeOptions,
) => Effect.Effect<void, never, Scope.Scope>

/** What may be swapped when Dark boots. Production passes nothing. */
export interface DarkRuntime {
  /** The room program each supervised room runs; tests inject scripted rooms. */
  readonly room?: RoomProgram
  /** Restart policy for supervised rooms; defaults to `defaultSupervision`. */
  readonly supervision?: Partial<SupervisionConfig>
}

/**
 * Boot the Dark world:
 * - Opens `<world>/logs/dark.jsonl` and emits `dark.boot` / `dark.shutdown`.
 * - Creates the shared live ChatHub for all rooms in this world.
 * - Starts the Amazon fulfillment service fiber (unless `--no-amazon`).
 * - Boots each Vigil room as a supervised fiber under `<world>/rooms/<id>/`:
 *   a crashing room is restarted with backoff, a repeatedly crashing one is
 *   quarantined, and the world itself keeps running either way.
 */
export const darkMain = (options: DarkOptions, runtime: DarkRuntime = {}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const worldDir = resolve(process.cwd(), options.worldDir)
      const roomIds = resolveBootRooms(options, worldDir)
      const logsDir = join(worldDir, "logs")
      mkdirSync(logsDir, { recursive: true })
      const worldLogPath = join(logsDir, "dark.jsonl")

      // One writer per log file: the world, Amazon and every room all append
      // to dark.jsonl through this single buffered sink, so their lines stay
      // in order and one flush covers them all.
      const worldJsonl = fileSink(worldLogPath)
      const worldLog = makeEventLog({
        jsonl: worldJsonl,
        tail: prefixedSink("dark", stderrSink),
      })

      // Registered first so it runs last: every room has stopped (and said so)
      // before the world's own shutdown line is written and the file closed.
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* Effect.sync(() =>
            worldLog.emit({ type: "dark.shutdown", source: "world", data: { world: worldDir, rooms: roomIds } }),
          )
          // The emergency drain is synchronous: even if the process is cut
          // short right after the signal, the last events are already on disk.
          yield* Effect.sync(() => worldLog.flushSync())
          yield* Effect.promise(() => worldJsonl.close())
        }),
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
          jsonl: worldJsonl,
          tail: prefixedSink("amazon", stderrSink),
        })
        const observeProvider = (call: ProviderCall): void =>
          amazonLog.emit({ type: "provider.call", source: "world", data: { ...call } })
        const savant = makeSavant({ metadata: () => ({ role: "amazon" }), onProviderCall: observeProvider })
        const snap = makeSnap({ metadata: () => ({ role: "amazon" }), onProviderCall: observeProvider })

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
        const startRoom: RoomProgram = runtime.room ?? ((layout, roomRuntime) => roomLife(layout, options.notes, roomRuntime))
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
          // The room's crashes are world log lines, but read on the tail as
          // this room's: the prefix is the room, not the world.
          const roomLog = makeEventLog({
            jsonl: worldJsonl,
            tail: prefixedSink(roomId, stderrSink),
          })
          yield* Effect.forkScoped(
            superviseRoom(
              startRoom(layout, {
                hub,
                tail: prefixedSink(roomId, stderrSink),
                ...(multiRoom ? { chatName: roomId } : {}),
              }),
              {
                roomId,
                log: roomLog,
                ...(runtime.supervision === undefined ? {} : { config: runtime.supervision }),
              },
            ),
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
