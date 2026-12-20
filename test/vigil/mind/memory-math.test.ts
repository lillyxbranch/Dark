import { describe, expect, test } from "bun:test"
import {
  cosineSimilarity,
  decodeEmbedding,
  embeddingWords,
  encodeEmbedding,
  LOCAL_EMBEDDING_DIMENSIONS,
  localEmbedding,
} from "../../../src/vigil/mind/memory/retrieval/embedding"
import {
  ageInDays,
  recency,
  reciprocalRank,
  rerankScore,
  retention,
  stabilityDays,
  wallAgeInDays,
} from "../../../src/vigil/mind/memory/retrieval/ranking"

describe("memory ranking", () => {
  test("age is measured in local days and never negative", () => {
    expect(ageInDays(0, 48)).toBe(1)
    expect(ageInDays(24, 48)).toBe(0.5)
    expect(ageInDays(48, 0)).toBe(0)
  })

  test("wall age is the fallback for memories from before beats", () => {
    expect(wallAgeInDays("2026-12-19T00:00:00.000Z", new Date("2026-12-20T00:00:00.000Z"))).toBe(1)
    expect(wallAgeInDays("2026-12-21T00:00:00.000Z", new Date("2026-12-20T00:00:00.000Z"))).toBe(0)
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

  test("the local embedder is deterministic and fixed-size", () => {
    const first = localEmbedding("the lamp hums softly")
    const second = localEmbedding("the lamp hums softly")

    expect(first).toEqual(second)
    expect(first).toHaveLength(LOCAL_EMBEDDING_DIMENSIONS)
    // Unit length, so cosine similarity is only about direction.
    const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0))
    expect(norm).toBeCloseTo(1, 10)
  })

  test("texts that share words land closer than unrelated ones", () => {
    const lamp = localEmbedding("the lamp hums in the corner")
    const sameLamp = localEmbedding("the lamp is in the corner, humming")
    const volcano = localEmbedding("a volcano erupted under the sea")

    expect(cosineSimilarity(lamp, sameLamp)).toBeGreaterThan(cosineSimilarity(lamp, volcano))
  })

  test("empty text has no direction, and the vector is always the asked size", () => {
    const empty = localEmbedding("")
    expect(empty.every((value) => value === 0)).toBe(true)
    expect(localEmbedding("anything at all", 8)).toHaveLength(8)
    expect(localEmbedding("anything at all", 0)).toEqual([])
  })

  test("the n-gram embedder hashes only meaningful words", () => {
    expect(embeddingWords("The lamp is in the corner")).toEqual(["lamp", "corner"])
    expect(localEmbedding("the lamp hums")).toEqual(localEmbedding("lamp hums"))
    // Nothing but stopwords leaves no direction at all.
    expect(localEmbedding("the of and").every((value) => value === 0)).toBe(true)
  })
})
