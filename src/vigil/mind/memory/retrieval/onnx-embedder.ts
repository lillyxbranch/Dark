/**
 * The shipped dense embedder: a local ONNX encoder (BGE-small class) behind
 * the `Embedder` descriptor. Inference is offline and deterministic - one
 * thread, sequential execution - and the model is loaded lazily from disk.
 *
 * `Embedder.embed` is synchronous by contract, while ONNX Runtime's JS API is
 * promise-based. A worker owns the session and the main thread waits on shared
 * memory for its answer (see `onnx-worker`), so the seam stays synchronous
 * without faking the runtime.
 */

import { existsSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import type { Embedder } from "../types"
import type { Pooling } from "./dense"

/** BGE-small's hidden width; the default model's output size. */
export const ONNX_EMBEDDING_DIMENSIONS = 384

/** The model the room looks for when none is configured. */
export const DEFAULT_EMBEDDING_MODEL = "bge-small-en-v1.5"

/** Where a room's embedding model lives: `DARK_EMBEDDING_MODEL_DIR` or `data/models/<model>`. */
export const embeddingModelDir = (): string =>
  process.env.DARK_EMBEDDING_MODEL_DIR ?? join(process.cwd(), "data", "models", DEFAULT_EMBEDDING_MODEL)

export interface EmbeddingModelFiles {
  readonly modelPath: string
  readonly vocabPath: string
}

/** The model and vocab files inside a model directory. */
export const embeddingModelFiles = (dir = embeddingModelDir()): EmbeddingModelFiles => ({
  modelPath: join(dir, "model.onnx"),
  vocabPath: join(dir, "vocab.txt"),
})

/** Whether both files of a local model are present: the backend can load. */
export const embeddingModelAvailable = (files: EmbeddingModelFiles = embeddingModelFiles()): boolean =>
  existsSync(files.modelPath) && existsSync(files.vocabPath)

export interface OnnxEmbedderOptions extends EmbeddingModelFiles {
  readonly dimensions?: number
  /** Ceiling for the tokenized input, special tokens included. */
  readonly maxTokens?: number
  /** `cls` for BGE, `mean` for Nomic-style encoders. */
  readonly pooling?: Pooling
  /** How long one embedding may take before it is treated as failed. */
  readonly timeoutMs?: number
}

/** The dense embedder plus the lifecycle a worker-backed model needs. */
export interface OnnxEmbedder extends Embedder {
  /** Settles when the model has loaded; rejects if it cannot. */
  readonly ready: () => Promise<void>
  readonly close: () => void
}

interface InitMessage {
  readonly type: "init"
  readonly modelPath: string
  readonly vocabPath: string
  readonly dimensions: number
  readonly maxTokens: number
  readonly pooling: Pooling
}

interface EmbedMessage {
  readonly type: "embed"
  readonly text: string
  readonly control: Int32Array
  readonly output: Float32Array
}

const WORKER_URL = new URL("./onnx-worker.ts", import.meta.url)

/**
 * Create the ONNX embedder. Loading happens in the worker; call `ready()`
 * before relying on vectors, and `close()` when the room shuts down.
 */
export const makeOnnxEmbedder = (options: OnnxEmbedderOptions): OnnxEmbedder => {
  const dimensions = Math.max(1, Math.floor(options.dimensions ?? ONNX_EMBEDDING_DIMENSIONS))
  const timeoutMs = options.timeoutMs ?? 120_000
  const worker = new Worker(WORKER_URL.href)
  const control = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2))
  const output = new Float32Array(new SharedArrayBuffer(Float32Array.BYTES_PER_ELEMENT * dimensions))
  let closed = false

  let settle: { readonly resolve: () => void; readonly reject: (error: Error) => void } | undefined
  const ready = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject }
  })
  // Whoever cares awaits `ready`; the failure is never an unhandled rejection
  // just because nobody did.
  void ready.catch(() => {})

  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as { readonly type?: string; readonly message?: string }
    if (message.type === "ready") settle?.resolve()
    else if (message.type === "failed") settle?.reject(new Error(message.message ?? "the embedding model failed to load"))
  }

  const init: InitMessage = {
    type: "init",
    modelPath: options.modelPath,
    vocabPath: options.vocabPath,
    dimensions,
    maxTokens: Math.max(2, Math.floor(options.maxTokens ?? 256)),
    pooling: options.pooling ?? "cls",
  }
  worker.postMessage(init)

  return {
    id: `onnx-${basename(dirname(options.modelPath))}-${dimensions}`,
    dimensions,
    ready: () => ready,
    embed: (text) => {
      if (closed) throw new Error("the embedder is closed")
      // The worker answers into shared memory; the main thread sleeps on it.
      Atomics.store(control, 0, 0)
      Atomics.store(control, 1, 0)
      const request: EmbedMessage = { type: "embed", text, control, output }
      worker.postMessage(request)
      const waited = Atomics.wait(control, 0, 0, timeoutMs)
      if (waited === "timed-out") throw new Error(`the embedding model did not answer within ${timeoutMs}ms`)
      const length = Atomics.load(control, 1)
      if (length < 0) throw new Error("the embedding model failed to embed the text")
      return Array.from(output.subarray(0, Math.min(length, dimensions)))
    },
    close: () => {
      if (closed) return
      closed = true
      worker.terminate()
    },
  }
}
