/**
 * Embeddings live as compact float32 blobs in SQLite.
 *
 * `sqlite-vec` would give us ANN indexes, but it is an optional extension; the
 * fallback the design allows is an embedding column with in-process cosine
 * ranking, which is what these helpers support.
 */

import { STOPWORDS, wordsOf } from "../../../../shared/text"

/** Pack a vector into a BLOB for storage. */
export const encodeEmbedding = (vector: readonly number[]): Uint8Array =>
  new Uint8Array(new Float32Array(vector).buffer)

/** Read a stored BLOB back as a float32 view. Copies so the buffer is aligned. */
export const decodeEmbedding = (blob: Uint8Array): Float32Array => {
  const copy = new Uint8Array(blob)
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / Float32Array.BYTES_PER_ELEMENT))
}

/** Cosine similarity in [-1, 1]; 0 when either vector has no direction. */
export const cosineSimilarity = (a: ArrayLike<number>, b: ArrayLike<number>): number => {
  const length = Math.min(a.length, b.length)
  let dot = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < length; index++) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (normA === 0 || normB === 0) return 0
  return dot / Math.sqrt(normA * normB)
}

/**
 * A float32 view over a stored BLOB: the embedding is read where it lives
 * instead of copied per query. Only unaligned bytes are copied, into a fresh
 * aligned buffer.
 */
export const embeddingView = (blob: Uint8Array): Float32Array => {
  const length = Math.floor(blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
  if (blob.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
    return new Float32Array(blob.buffer, blob.byteOffset, length)
  }
  return new Float32Array(new Uint8Array(blob).buffer, 0, length)
}

/** Cosine similarity between a vector and a stored embedding, without decoding it. */
export const cosineSimilarityBlob = (a: ArrayLike<number>, blob: Uint8Array): number =>
  cosineSimilarity(a, embeddingView(blob))

/** How many dimensions the local embedder produces. */
export const LOCAL_EMBEDDING_DIMENSIONS = 256

/** The meaningful words of a text, lowercase: what its n-grams are built from. */
export const embeddingWords = (text: string): readonly string[] =>
  wordsOf(text).filter((word) => !STOPWORDS.has(word))

/** The n-grams a text contributes: each word, and each adjacent pair. */
const nGrams = (text: string): readonly string[] => {
  const words = embeddingWords(text)
  const grams: string[] = []
  for (let index = 0; index < words.length; index++) {
    grams.push(words[index] as string)
    const next = words[index + 1]
    if (next !== undefined) grams.push(`${words[index]} ${next}`)
  }
  return grams
}

/** FNV-1a over a string: 32 bits, stable across runs and machines. */
const hashGram = (gram: string): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < gram.length; index++) {
    hash ^= gram.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/**
 * A deterministic local embedder: hashed word and word-pair counts projected
 * into a fixed number of dimensions, signed so collisions cancel instead of
 * only adding, then normalized to unit length. Similar texts share n-grams and
 * so land near each other; no model, no network, the same text always the same
 * vector.
 */
export const localEmbedding = (text: string, dimensions = LOCAL_EMBEDDING_DIMENSIONS): readonly number[] => {
  const size = Math.max(0, Math.floor(dimensions))
  if (size === 0) return []
  const vector = new Array<number>(size).fill(0)
  for (const gram of nGrams(text)) {
    const hash = hashGram(gram)
    const bucket = hash % size
    const sign = (hash & 0x80000000) === 0 ? 1 : -1
    vector[bucket] = (vector[bucket] ?? 0) + sign
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  return norm === 0 ? vector : vector.map((value) => value / norm)
}

/**
 * Default pluggable embedder using the local FNV-1a n-gram hasher. This is the
 * no-model fallback: when a local ONNX model is shipped, room boot injects the
 * dense embedder through `MemoryOptions.embedder` instead.
 */
export const localEmbedder = {
  id: `local-fnv1a-${LOCAL_EMBEDDING_DIMENSIONS}`,
  dimensions: LOCAL_EMBEDDING_DIMENSIONS,
  embed: (text: string): readonly number[] => localEmbedding(text, LOCAL_EMBEDDING_DIMENSIONS),
} as const
