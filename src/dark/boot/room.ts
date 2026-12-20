import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime, Scope } from "effect"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { startLife } from "./life"
import { makeEventLog, type LogSink } from "../logging/event-log"
import { fileSink, stderrSink } from "../logging/sinks"
import { localEmbedder } from "../../vigil/mind/memory/retrieval/embedding"
import { makeMemory } from "../../vigil/mind/memory/store/memory"
import type { Memory } from "../../vigil/mind/memory/store/memory"
import type { RoomLayout } from "../rooms/layout"
import type { ChatHub } from "../services/chat/bus"

/**
 * SIGINT/SIGTERM are the documented ways to stop a room, and a graceful stop
 * is not an error: map interruption to exit code 0. Real failures keep theirs.
 */
const cleanInterruptTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}

export interface RoomRuntimeOptions {
  readonly hub?: ChatHub
  readonly tail?: LogSink
  readonly chatName?: string
}

/**
 * One room's life: announce the room and its volumes, open its mind, and run
 * Vigil until interrupted. The caller owns the scope, so the room's finalizers
 * run when that scope closes.
 */
export const roomLife = (
  room: RoomLayout,
  operatorNotes: readonly string[] = [],
  runtime: RoomRuntimeOptions = {},
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const log = yield* Effect.sync(() => {
      mkdirSync(room.logs, { recursive: true })
      return makeEventLog({
        jsonl: fileSink(join(room.logs, "events.jsonl")),
        tail: runtime.tail ?? stderrSink,
      })
    })
    yield* Effect.sync(() =>
      log.emit({
        type: "vigil.room",
        source: "vigil",
        data: {
          room: room.id,
          capacity: room.capacity,
          world: room.world,
          data: room.data,
          database: room.database,
          orders: room.orders,
          inventory: room.inventory,
          pid: process.pid,
        },
      }),
    )

    const memory: Memory = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeMemory({
          filename: room.database,
          embedder: localEmbedder,
          // Memory ages in the same local beats the room lives: the life
          // record is its clock. Read lazily - the record is reconciled
          // later, when startLife wakes.
          localBeat: (): number => memory.life()?.livedTicks ?? 0,
        }),
      ),
      (mind) => Effect.sync(() => mind.close()),
    )

    yield* startLife({
      log,
      memory,
      roomId: room.id,
      worldDir: room.world,
      ...(operatorNotes.length === 0 ? {} : { notes: operatorNotes }),
      ...(runtime.hub === undefined ? {} : { hub: runtime.hub }),
      ...(runtime.chatName === undefined ? {} : { chatName: runtime.chatName }),
    })
    yield* Effect.never
  })

/** One room as its own scoped program: the scope is closed when it ends. */
export const roomMain = (
  room: RoomLayout,
  operatorNotes: readonly string[] = [],
  runtime: RoomRuntimeOptions = {},
): Effect.Effect<void> => Effect.scoped(roomLife(room, operatorNotes, runtime))

/** Run one room as the process's main effect. */
export const runRoom = (room: RoomLayout, operatorNotes: readonly string[] = []): void => {
  BunRuntime.runMain({ teardown: cleanInterruptTeardown })(roomMain(room, operatorNotes))
}
