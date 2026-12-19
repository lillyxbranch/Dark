import { Context, Effect, Layer } from "effect"
import { makeMemory, type Memory, type MemoryOptions } from "./memory"

/**
 * The Memory service as the rest of the harness sees it.
 *
 * The database is a scoped resource: building the layer opens it, tearing the
 * layer down closes it - so tests get an in-memory mind per scope and the
 * daemon gets one file-backed mind for its whole life.
 */
export class MemoryService extends Context.Service<MemoryService, Memory>()("dark/Memory") {}

export const memoryLayer = (options: MemoryOptions = {}): Layer.Layer<MemoryService> =>
  Layer.effect(
    MemoryService,
    Effect.acquireRelease(
      Effect.sync(() => makeMemory(options)),
      (memory) => Effect.sync(() => memory.close()),
    ),
  )
