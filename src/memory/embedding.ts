/**
 * Embeddings live as compact float32 blobs in SQLite.
 *
 * `sqlite-vec` would give us ANN indexes, but it is an optional extension; the
 * fallback the design allows is an embedding column with in-process cosine
 * ranking, which is what these helpers support.
 */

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
