import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory, toFtsFallbackQuery, toFtsQuery } from "../../../src/vigil/mind/memory/store/memory"
import { semanticFixtureEmbedder } from "../../support/fixtures"

describe("memory: query terms", () => {
  test("only meaningful, distinct terms survive", () => {
    expect(toFtsQuery("I am in the dark dark")).toBe(`"dark"`)
  })

  test("stopwords and terms shorter than three characters say nothing", () => {
    expect(toFtsQuery("I am in the")).toBeNull()
    expect(toFtsFallbackQuery("a go to the")).toBeNull()
  })

  test("the first query requires every term; the fallback accepts any", () => {
    expect(toFtsQuery("volcano eruption")).toBe(`"volcano" AND "eruption"`)
    expect(toFtsFallbackQuery("volcano eruption")).toBe(`"volcano" OR "eruption"`)
  })
})

describe("memory: keyword recall", () => {
  const firstPerson = () => {
    const memory = makeMemory()
    memory.writeEpisode({ summary: "I am in the dark" })
    memory.writeEpisode({ summary: "I am happy" })
    memory.writeEpisode({ summary: "I am tired" })
    return memory
  }

  test("a first-person query matches what it says, not every first-person episode", () => {
    expect(firstPerson().recall("I am in the dark", 5).map((hit) => hit.text)).toEqual(["I am in the dark"])
  })

  test("a stopword-only query returns nothing", () => {
    expect(firstPerson().recall("I am in the", 5)).toEqual([])
  })

  test("AND comes first: every term must match when that finds something", () => {
    const memory = makeMemory()
    memory.writeEpisode({ summary: "volcano eruption" })
    memory.writeEpisode({ summary: "volcano quiet" })

    expect(memory.recall("volcano eruption", 5).map((hit) => hit.text)).toEqual(["volcano eruption"])
  })

  test("OR is the fallback: when no memory has every term, any term still matches", () => {
    const memory = makeMemory()
    memory.writeEpisode({ summary: "volcano" })
    memory.writeEpisode({ summary: "eruption" })

    const texts = memory.recall("volcano eruption", 5).map((hit) => hit.text)
    expect(texts.sort()).toEqual(["eruption", "volcano"])
  })
})

describe("memory: semantic recall", () => {
  test("a semantic embedder retrieves a memory that shares no word with the query", () => {
    const memory = makeMemory({ embedder: semanticFixtureEmbedder })
    memory.writeEpisode({ summary: "lonely night" })

    expect(memory.recall("alone", 3).map((hit) => hit.text)).toEqual(["lonely night"])
  })

  test("a stopword-only query stays empty even when the embedder could map it", () => {
    // A dense embedder gives every text a direction; only the query's lack of
    // meaning keeps it from matching.
    const memory = makeMemory({ embed: () => [1, 1, 1] })
    memory.writeEpisode({ summary: "lonely night" })

    expect(memory.recall("I am in the", 5)).toEqual([])
  })

  test("a short but meaningful query still reaches the vector path", () => {
    const memory = makeMemory({ embed: () => [1, 1, 1] })
    memory.writeEpisode({ summary: "lonely night" })

    // "go" is too short for FTS but is not a stopword: the dense path still looks.
    expect(memory.recall("go", 5).map((hit) => hit.text)).toEqual(["lonely night"])
  })

  test("a stored vector from a different embedder is skipped, not compared", () => {
    const dir = mkdtempSync(join(tmpdir(), "dark-recall-"))
    const filename = join(dir, "memory.sqlite")
    try {
      const written = makeMemory({ filename, embedder: { id: "two", dimensions: 2, embed: () => [1, 0] } })
      written.writeEpisode({ summary: "lonely night" })
      written.close()

      // The same prefix with a longer query vector would score 1.0 if the
      // lengths were ignored; a changed embedder means the vectors no longer
      // live in the same space.
      const reread = makeMemory({ filename, embedder: { id: "three", dimensions: 3, embed: () => [1, 0, 0] } })
      expect(reread.recall("alone", 5)).toEqual([])
      reread.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

