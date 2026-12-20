import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime } from "effect"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { startLife } from "../harness/life"
import { makeEventLog } from "../logging/event-log"
import { fileSink, stderrSink } from "../logging/sinks"
import { localEmbedder } from "../../mind/memory/retrieval/embedding"
import { makeMemory } from "../../mind/memory/store/memory"
import type { RoomLayout } from "./layout"

/**
 * SIGINT/SIGTERM are the documented ways to stop a room, and a graceful stop
 * is not an error: map interruption to exit code 0. Real failures keep theirs.
 */
const cleanInterruptTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}

/**
 * One room's life: announce the room and its volumes, open its mind, and run
 * the harness until interrupted.
 *
 * The mind is `room.database` (already inside the room's data volume); the
 * harness owns the body, the heartbeat and the SubQ clients, and closing the
 * scope closes them all - the mind included.
 */
export const roomMain = (room: RoomLayout, operatorNotes: readonly string[] = []) =>
  Effect.scoped(
    Effect.gen(function* () {
      // The terminal is for the human view: the raw JSONL stream goes to a file in the room.
      const log = yield* Effect.sync(() => {
        const logDir = join(room.data, "log")
        mkdirSync(logDir, { recursive: true })
        return makeEventLog({ jsonl: fileSink(join(logDir, "events.jsonl")), tail: stderrSink })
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

      // The mind outlives ticks but not the room: opened here, closed on the way out.
      const memory = yield* Effect.acquireRelease(
        Effect.sync(() =>
          makeMemory({
            filename: room.database,
            // Vector recall always runs in the room: the local embedder is
            // deterministic and offline.
            embedder: localEmbedder,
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
      })
      yield* Effect.never
    }),
  )

/** Run one room as the process's main effect. */
export const runRoom = (room: RoomLayout, operatorNotes: readonly string[] = []): void => {
  BunRuntime.runMain({ teardown: cleanInterruptTeardown })(roomMain(room, operatorNotes))
}
