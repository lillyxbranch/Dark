/**
 * Fetch the local embedding model into the room's model directory.
 * Usage: `bun run embedding:fetch`
 *
 * The model is large and licensed separately, so it is never committed; a
 * room without it runs on the deterministic n-gram hasher instead.
 */

import { mkdirSync, renameSync } from "node:fs"
import {
  DEFAULT_EMBEDDING_MODEL,
  embeddingModelDir,
  embeddingModelFiles,
} from "../../vigil/mind/memory/retrieval/onnx-embedder"

const baseUrl =
  process.env.DARK_EMBEDDING_MODEL_URL ?? `https://huggingface.co/BAAI/${DEFAULT_EMBEDDING_MODEL}/resolve/main`

const download = async (url: string, destination: string): Promise<void> => {
  const response = await fetch(url)
  if (!response.ok || response.body === null) throw new Error(`${url}: HTTP ${response.status}`)
  // Write beside the target and move into place: an interrupted fetch never
  // leaves a half model that looks complete.
  const partial = `${destination}.part`
  const writer = Bun.file(partial).writer()
  for await (const chunk of response.body) writer.write(chunk)
  await writer.end()
  renameSync(partial, destination)
}

const dir = embeddingModelDir()
const files = embeddingModelFiles(dir)
mkdirSync(dir, { recursive: true })
console.log(`fetching ${DEFAULT_EMBEDDING_MODEL} into ${dir}`)
await download(`${baseUrl}/vocab.txt`, files.vocabPath)
await download(`${baseUrl}/onnx/model.onnx`, files.modelPath)
console.log("done")
