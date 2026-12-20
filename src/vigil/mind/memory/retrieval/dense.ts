/**
 * Turning a transformer's token states into one sentence vector: the last
 * step between an ONNX encoder and the `Embedder` seam.
 */

export type Pooling = "cls" | "mean"

export interface SentenceEmbeddingOptions {
  /** Width of one token state. */
  readonly dimensions: number
  /** How many token states the hidden state holds. */
  readonly tokens: number
  /** `cls` keeps the first token (BGE); `mean` averages them (Nomic-style). */
  readonly pooling?: Pooling
}

/**
 * Pool a flat `[tokens, dimensions]` hidden state into one unit vector.
 * Unit length makes cosine similarity a pure comparison of direction.
 */
export const sentenceEmbedding = (
  hidden: ArrayLike<number>,
  options: SentenceEmbeddingOptions,
): Float32Array => {
  const { dimensions, tokens } = options
  const vector = new Float32Array(dimensions)
  if (dimensions <= 0) return vector
  const usable = Math.max(0, Math.min(tokens, Math.floor(hidden.length / dimensions)))
  if ((options.pooling ?? "cls") === "cls") {
    for (let index = 0; index < dimensions; index++) vector[index] = hidden[index] ?? 0
  } else if (usable > 0) {
    for (let token = 0; token < usable; token++) {
      for (let index = 0; index < dimensions; index++) {
        vector[index] = (vector[index] ?? 0) + (hidden[token * dimensions + index] ?? 0) / usable
      }
    }
  }
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm)
  if (norm === 0) return vector
  for (let index = 0; index < dimensions; index++) vector[index] = (vector[index] ?? 0) / norm
  return vector
}
