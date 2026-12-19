import { BunRuntime } from "@effect/platform-bun"
import { Cause, Effect, Exit, Runtime } from "effect"
import { boot } from "../boot"
import { makeEventLog } from "../logging/event-log"
import { stderrSink, stdoutSink } from "../logging/sinks"
import type { RoomLayout } from "./room"

/**
 * SIGINT/SIGTERM are the documented ways to stop a room, and a graceful stop
 * is not an error: map interruption to exit code 0. Real failures keep theirs.
 */
const cleanInterruptTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) onExit(0)
  else Runtime.defaultTeardown(exit, onExit)
}

/**
 * One room's life: announce the room and its volumes, boot the embedded host
 * with exactly this room's mind, then live until interrupted.
 *
 * The mind is `room.database` (already inside the room's data volume) and the
 * OpenCode location stays the directory the room was started from, so the
 * project's configuration is what the room reads - while OpenCode's global data
 * root was scoped to the room by the launcher before this module loaded.
 */
export const roomMain = (room: RoomLayout, operatorNotes: readonly string[] = []) =>
  Effect.scoped(
    Effect.gen(function* () {
      const log = makeEventLog({ jsonl: stdoutSink, tail: stderrSink })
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
      yield* boot({
        log,
        directory: process.cwd(),
        pluginOptions: {
          databaseFile: room.database,
          roomId: room.id,
          worldDir: room.world,
          ...(operatorNotes.length === 0 ? {} : { notes: operatorNotes }),
        },
      })
      yield* Effect.never
    }),
  )

/** Run one room as the process's main effect. */
export const runRoom = (room: RoomLayout, operatorNotes: readonly string[] = []): void => {
  BunRuntime.runMain({ teardown: cleanInterruptTeardown })(roomMain(room, operatorNotes))
}
