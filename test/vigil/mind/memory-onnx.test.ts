import { describe, expect, test } from "bun:test"
import { cosineSimilarity } from "../../../src/vigil/mind/memory/retrieval/embedding"
import {
  embeddingModelAvailable,
  embeddingModelFiles,
  makeOnnxEmbedder,
} from "../../../src/vigil/mind/memory/retrieval/onnx-embedder"

// The model itself is not committed (it is large and licensed separately):
// fetch it into data/models and these tests exercise the real backend. Without
// it they skip cleanly and the deterministic fixture embedder still covers the
// semantic path.
const FILES = embeddingModelFiles()

describe("memory: ONNX embedder", () => {
  test("a missing model is reported as unavailable, not guessed at", () => {
    expect(embeddingModelAvailable({ modelPath: "/nonexistent/model.onnx", vocabPath: "/nonexistent/vocab.txt" })).toBe(
      false,
    )
  })

  test.skipIf(!embeddingModelAvailable(FILES))(
    "loads locally and returns stable vectors for a fixed input",
    async () => {
      const embedder = makeOnnxEmbedder(FILES)
      try {
        await embedder.ready()

        const first = embedder.embed("the lamp hums in the corner")
        const second = embedder.embed("the lamp hums in the corner")
        expect(first).toEqual(second)
        expect(first).toHaveLength(embedder.dimensions)
        const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0))
        expect(norm).toBeCloseTo(1, 5)

        // Meaning, not words: a paraphrase lands closer than an unrelated text.
        const paraphrase = embedder.embed("a lamp humming in the corner")
        const unrelated = embedder.embed("a volcano erupted under the sea")
        expect(cosineSimilarity(first, paraphrase)).toBeGreaterThan(cosineSimilarity(first, unrelated))
      } finally {
        embedder.close()
      }
    },
    180_000,
  )
})
