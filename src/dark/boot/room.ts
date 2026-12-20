import { BunRuntime } from "@effect/platform-bun"
import { Deferred, Effect, Scope, type Semaphore } from "effect"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { startLife } from "./life"
import { resolveRoomEmbedder } from "./embedder"
import { cleanInterruptTeardown } from "./teardown"
import { makeEventLog, type LogSink } from "../logging/event-log"
import { fileSink, stderrSink } from "../logging/sinks"
import { makeMemory } from "../../vigil/mind/memory/store/memory"
import type { Memory } from "../../vigil/mind/memory/store/memory"
import type { Embedder } from "../../vigil/mind/memory/types"
import type { RoomLayout } from "../rooms/layout"
import type { ChatHub } from "../services/chat/bus"

export interface RoomRuntimeOptions {
  readonly hub?: ChatHub
  readonly tail?: LogSink
  readonly chatName?: string
  /** The world's shared SubQ request limiter, when the room runs under Dark. */
  readonly limiter?: Semaphore.Semaphore
  /** What the room thinks with; defaults to the local ONNX model, else the hasher. */
  readonly embedder?: Embedder
  /** Whether the Amazon app (and its order feed) exists in this room; off unless the world runs it. */
  readonly amazon?: boolean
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
    const jsonl = yield* Effect.sync(() => {
      mkdirSync(room.logs, { recursive: true })
      return fileSink(join(room.logs, "events.jsonl"))
    })
    const log = makeEventLog({
      jsonl,
      tail: runtime.tail ?? stderrSink,
      context: { room: room.id },
    })

    // Registered before the mind's own finalizers, so it runs after them: the
    // shutdown line they emit is drained synchronously, and only then is the
    // flush timer stopped.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Effect.sync(() => log.flushSync())
        yield* Effect.promise(() => jsonl.close())
      }),
    )

    // The embedder is the room's, not the memory's: injected here, loaded
    // once, and released after the mind that uses it.
    const roomEmbedder = yield* Effect.acquireRelease(
      Effect.sync(() =>
        resolveRoomEmbedder(runtime.embedder === undefined ? {} : { embedder: runtime.embedder }),
      ),
      (held) => Effect.sync(() => held.close()),
    )
    yield* Effect.promise(() => roomEmbedder.ready())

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
          embedder: roomEmbedder.embedder.id,
          pid: process.pid,
        },
      }),
    )

    const memory: Memory = yield* Effect.acquireRelease(
      Effect.sync(() =>
        makeMemory({
          filename: room.database,
          embedder: roomEmbedder.embedder,
          // Memory ages in the same local beats the room lives: the life
          // record is its clock. Read lazily - the record is reconciled
          // later, when startLife wakes.
          localBeat: (): number => memory.life()?.livedTicks ?? 0,
          // A damaged row reads as empty; the operator gets the raw remains.
          onCorrupt: (id, raw) =>
            log.emit({
              type: "memory.corrupt",
              source: "vigil",
              data: { id, raw: raw.slice(0, 200) },
            }),
        }),
      ),
      (mind) => Effect.sync(() => mind.close()),
    )

    // The heartbeat normally lives until the scope closes. With the opt-in
    // hard stop configured it can end the day by itself, and this deferred is
    // how that ends the room cleanly rather than leaving it waiting forever.
    const stopped = yield* Deferred.make<void>()
    yield* startLife({
      log,
      memory,
      roomId: room.id,
      worldDir: room.world,
      dataDir: room.data,
      ...(operatorNotes.length === 0 ? {} : { notes: operatorNotes }),
      ...(runtime.hub === undefined ? {} : { hub: runtime.hub }),
      ...(runtime.chatName === undefined ? {} : { chatName: runtime.chatName }),
      ...(runtime.limiter === undefined ? {} : { limiter: runtime.limiter }),
      ...(runtime.amazon === undefined ? {} : { amazon: runtime.amazon }),
      onStopped: Deferred.succeed(stopped, undefined).pipe(Effect.asVoid),
    })
    yield* Deferred.await(stopped)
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
