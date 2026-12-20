/**
 * What a room thinks with: the embedder injected into its memory, and the
 * lifecycle that goes with a model-backed one.
 */

import { localEmbedder } from "../../vigil/mind/memory/retrieval/embedding"
import {
  embeddingModelAvailable,
  embeddingModelFiles,
  makeOnnxEmbedder,
  type EmbeddingModelFiles,
} from "../../vigil/mind/memory/retrieval/onnx-embedder"
import type { Embedder } from "../../vigil/mind/memory/types"

/** The embedder a room boots with, plus what must be released with it. */
export interface RoomEmbedder {
  readonly embedder: Embedder
  /** Settles when a dense model has loaded; resolves at once for the hasher. */
  readonly ready: () => Promise<void>
  readonly close: () => void
}

export interface RoomEmbedderOptions {
  /** An embedder from the caller (a test, another deployment): it wins. */
  readonly embedder?: Embedder
  /** The local ONNX model to prefer; defaults to the room's model directory. */
  readonly files?: EmbeddingModelFiles
}

const idle = (embedder: Embedder): RoomEmbedder => ({
  embedder,
  ready: () => Promise.resolve(),
  close: () => {},
})

/**
 * Pick the room's embedder: the injected one, else the local ONNX model when
 * its files are present, else the deterministic n-gram hasher so a room
 * without a model still runs. The ONNX model is the shipped dense backend;
 * the hasher is only the no-model fallback.
 */
export const resolveRoomEmbedder = (options: RoomEmbedderOptions = {}): RoomEmbedder => {
  if (options.embedder !== undefined) return idle(options.embedder)
  const files = options.files ?? embeddingModelFiles()
  if (!embeddingModelAvailable(files)) return idle(localEmbedder)
  const onnx = makeOnnxEmbedder(files)
  return { embedder: onnx, ready: onnx.ready, close: onnx.close }
}
