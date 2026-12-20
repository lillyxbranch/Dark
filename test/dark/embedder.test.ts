import { describe, expect, test } from "bun:test"
import { resolveRoomEmbedder } from "../../src/dark/boot/embedder"
import { localEmbedder } from "../../src/vigil/mind/memory/retrieval/embedding"
import { embeddingModelAvailable, embeddingModelFiles } from "../../src/vigil/mind/memory/retrieval/onnx-embedder"
import { semanticFixtureEmbedder } from "../support/fixtures"

const MISSING_MODEL = { modelPath: "/nonexistent/model.onnx", vocabPath: "/nonexistent/vocab.txt" }
const FILES = embeddingModelFiles()

describe("room embedder", () => {
  test("an injected embedder is used as-is", async () => {
    const resolved = resolveRoomEmbedder({ embedder: semanticFixtureEmbedder, files: MISSING_MODEL })
    expect(resolved.embedder).toBe(semanticFixtureEmbedder)
    await resolved.ready()
    resolved.close()
  })

  test("without a local model the room falls back to the deterministic hasher", async () => {
    const resolved = resolveRoomEmbedder({ files: MISSING_MODEL })
    expect(resolved.embedder).toBe(localEmbedder)
    await resolved.ready()
    resolved.close()
  })

  // Skips cleanly when the model has not been fetched (see `embedding:fetch`).
  test.skipIf(!embeddingModelAvailable(FILES))(
    "with a local model the room boots the ONNX embedder",
    async () => {
      const resolved = resolveRoomEmbedder({ files: FILES })
      try {
        expect(resolved.embedder.id).toStartWith("onnx-")
        await resolved.ready()
        expect(resolved.embedder.embed("the lamp hums")).toHaveLength(resolved.embedder.dimensions)
      } finally {
        resolved.close()
      }
    },
    180_000,
  )
})
