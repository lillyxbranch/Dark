import { describe, expect, test } from "bun:test"
import { cosineSimilarity, decodeEmbedding, encodeEmbedding } from "../src/memory/embedding"
import {
  ageInDays,
  recency,
  reciprocalRank,
  rerankScore,
  retention,
  stabilityDays,
} from "../src/memory/ranking"

describe("memory ranking", () => {
  test("age is measured in days and never negative", () => {
    expect(ageInDays("2026-12-19T00:00:00.000Z", new Date("2026-12-20T00:00:00.000Z"))).toBe(1)
    expect(ageInDays("2026-12-21T00:00:00.000Z", new Date("2026-12-20T00:00:00.000Z"))).toBe(0)
  })

  test("recency shrinks with age", () => {
    expect(recency(0)).toBe(1)
    expect(recency(10)).toBeLessThan(recency(1))
  })

  test("retention follows the forgetting curve R = exp(-Δt / S)", () => {
    expect(retention(0, 7)).toBe(1)
    expect(retention(7, 7)).toBeCloseTo(Math.exp(-1), 10)
  })

  test("important and often-used memories retain longer", () => {
    const faint = retention(30, stabilityDays(0.2, 0))
    const strong = retention(30, stabilityDays(0.9, 3))
    expect(stabilityDays(0.9, 3)).toBeGreaterThan(stabilityDays(0.2, 0))
    expect(strong).toBeGreaterThan(faint)
  })

  test("RRF rewards higher ranks, and more lists add up", () => {
    expect(reciprocalRank(1)).toBeGreaterThan(reciprocalRank(2))
    expect(reciprocalRank(1) + reciprocalRank(1)).toBeGreaterThan(reciprocalRank(1))
  })

  test("a rerank score is the product of its four factors", () => {
    expect(rerankScore({ recency: 0.5, importance: 0.5, relevance: 0.5, retention: 0.5 })).toBeCloseTo(0.0625, 10)
  })
})

describe("memory embeddings", () => {
  test("cosine similarity compares direction, not length", () => {
    expect(cosineSimilarity([1, 0], [2, 0])).toBeCloseTo(1)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0)
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0)
  })

  test("an embedding survives a round trip through its stored blob", () => {
    const vector = [0.25, -1.5, 3]
    expect([...decodeEmbedding(encodeEmbedding(vector))]).toEqual(vector)
  })
})
