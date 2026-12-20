/**
 * The worker half of the ONNX embedder: it owns the inference session and the
 * tokenizer, and answers embed requests through shared memory so the main
 * thread can wait synchronously on `Embedder.embed`.
 *
 * Protocol: `init` once, then `embed` requests, each with a two-slot control
 * array (state, result length; negative length means failure) and an output
 * buffer the worker fills before notifying.
 */

import * as ort from "onnxruntime-node"
import { readFileSync } from "node:fs"
import { sentenceEmbedding, type Pooling } from "./dense"
import { loadVocab, tokenize } from "./wordpiece"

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

type Request = InitMessage | EmbedMessage

interface WorkerScope {
  onmessage: ((event: MessageEvent<Request>) => void) | null
  postMessage: (message: unknown) => void
}

const scope = globalThis as unknown as WorkerScope

let session: ort.InferenceSession | null = null
let vocab: ReadonlyMap<string, number> = new Map()
let settings: { readonly dimensions: number; readonly maxTokens: number; readonly pooling: Pooling } | null = null
let initializing: Promise<void> | null = null

const load = async (message: InitMessage): Promise<void> => {
  vocab = loadVocab(readFileSync(message.vocabPath, "utf8"))
  settings = { dimensions: message.dimensions, maxTokens: message.maxTokens, pooling: message.pooling }
  // One thread, sequential execution: the same text always the same vector.
  session = await ort.InferenceSession.create(message.modelPath, {
    executionMode: "sequential",
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  })
}

/** Wake the waiting main thread, with either a length or a failure. */
const answer = (control: Int32Array, length: number): void => {
  Atomics.store(control, 1, length)
  Atomics.store(control, 0, length < 0 ? 2 : 1)
  Atomics.notify(control, 0)
}

const embed = async (message: EmbedMessage): Promise<void> => {
  try {
    await initializing
    if (session === null || settings === null) throw new Error("the embedding model is not loaded")
    const { ids, attentionMask } = tokenize(message.text, vocab, { maxTokens: settings.maxTokens })
    const sequence = ids.length
    const feeds: Record<string, ort.Tensor> = {
      input_ids: new ort.Tensor("int64", BigInt64Array.from(ids.map((id) => BigInt(id))), [1, sequence]),
      attention_mask: new ort.Tensor(
        "int64",
        BigInt64Array.from(attentionMask.map((mask) => BigInt(mask))),
        [1, sequence],
      ),
      token_type_ids: new ort.Tensor("int64", new BigInt64Array(sequence), [1, sequence]),
    }
    const results = await session.run(feeds)
    const name = session.outputNames[0]
    const output = name === undefined ? undefined : results[name]
    if (output === undefined) throw new Error("the embedding model returned no output")
    const hidden = output.data as Float32Array
    const last = output.dims[output.dims.length - 1] ?? settings.dimensions
    const tokens = output.dims.length === 3 ? (output.dims[1] ?? 1) : 1
    const vector = sentenceEmbedding(hidden, { dimensions: last, tokens, pooling: settings.pooling })
    message.output.set(vector.subarray(0, message.output.length))
    answer(message.control, Math.min(vector.length, message.output.length))
  } catch (error) {
    answer(message.control, -1)
    console.error(`embedding worker: ${error instanceof Error ? error.message : String(error)}`)
  }
}

scope.onmessage = (event) => {
  const message = event.data
  if (message.type === "init") {
    initializing = load(message)
    initializing.then(
      () => scope.postMessage({ type: "ready" }),
      (error: unknown) =>
        scope.postMessage({
          type: "failed",
          message: error instanceof Error ? error.message : String(error),
        }),
    )
  } else {
    void embed(message)
  }
}
