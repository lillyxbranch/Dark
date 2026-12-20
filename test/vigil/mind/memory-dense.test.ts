import { describe, expect, test } from "bun:test"
import { sentenceEmbedding } from "../../../src/vigil/mind/memory/retrieval/dense"

describe("dense embeddings", () => {
  // Two tokens of three dimensions: the first is the CLS vector.
  const hidden = [3, 4, 0, 0, 0, 5]

  test("CLS pooling keeps the first token, normalized to unit length", () => {
    const vector = sentenceEmbedding(hidden, { dimensions: 3, tokens: 2, pooling: "cls" })
    expect(vector[0]).toBeCloseTo(0.6, 6)
    expect(vector[1]).toBeCloseTo(0.8, 6)
    expect(vector[2]).toBe(0)
  })

  test("mean pooling averages every token, then normalizes", () => {
    const vector = sentenceEmbedding(hidden, { dimensions: 3, tokens: 2, pooling: "mean" })
    // Mean is [1.5, 2, 2.5]; its norm is sqrt(12.5).
    const norm = Math.sqrt(1.5 ** 2 + 2 ** 2 + 2.5 ** 2)
    expect(vector[0]).toBeCloseTo(1.5 / norm, 6)
    expect(vector[1]).toBeCloseTo(2 / norm, 6)
    expect(vector[2]).toBeCloseTo(2.5 / norm, 6)
  })

  test("a vector with no direction stays zero instead of dividing by zero", () => {
    expect([...sentenceEmbedding([0, 0, 0], { dimensions: 3, tokens: 1 })]).toEqual([0, 0, 0])
  })
})
