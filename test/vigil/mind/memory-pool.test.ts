import { describe, expect, test } from "bun:test"
import { recallPool } from "../../../src/vigil/mind/memory/retrieval/pool"
import type { RecallHit } from "../../../src/vigil/mind/memory/types"
import { testMemory } from "../../support/fixtures"

const hit = (id: string, score = 0.5): RecallHit => ({ id, type: "episode", text: id, score })

describe("recall pool: one recall shared fairly across cues", () => {
  test("round-robins the cues so the first cannot fill every slot", () => {
    const hitsByCue: Record<string, readonly RecallHit[]> = {
      lamp: [hit("lamp-1"), hit("lamp-2"), hit("lamp-3")],
      ocean: [hit("ocean-1"), hit("ocean-2")],
    }

    const pool = recallPool(["lamp", "ocean"], 5, 4, (cue) => hitsByCue[cue] ?? [])

    expect(pool.map((entry) => entry.id)).toEqual(["lamp-1", "ocean-1", "lamp-2", "ocean-2"])
  })

  test("a memory both cues found appears once, and the free slot goes to the next cue", () => {
    const shared = hit("shared")
    const hitsByCue: Record<string, readonly RecallHit[]> = {
      lamp: [shared, hit("lamp-2")],
      ocean: [shared, hit("ocean-2")],
    }

    const pool = recallPool(["lamp", "ocean"], 5, 4, (cue) => hitsByCue[cue] ?? [])

    expect(pool.map((entry) => entry.id)).toEqual(["shared", "lamp-2", "ocean-2"])
  })

  test("a cue with fewer hits does not stall the others", () => {
    const hitsByCue: Record<string, readonly RecallHit[]> = {
      lamp: [hit("lamp-1"), hit("lamp-2")],
      ocean: [hit("ocean-1")],
      star: [hit("star-1"), hit("star-2")],
    }

    const pool = recallPool(["lamp", "ocean", "star"], 5, 5, (cue) => hitsByCue[cue] ?? [])

    expect(pool.map((entry) => entry.id)).toEqual(["lamp-1", "ocean-1", "star-1", "lamp-2", "star-2"])
  })

  test("is bounded by the total, respects per-cue depth, and ignores blank cues", () => {
    const asked: string[] = []
    const recall = (cue: string): readonly RecallHit[] => {
      asked.push(cue)
      return [hit(`${cue}-1`), hit(`${cue}-2`), hit(`${cue}-3`)]
    }

    expect(recallPool(["lamp", "  ", "lamp", "ocean"], 2, 3, recall).map((entry) => entry.id)).toEqual([
      "lamp-1",
      "ocean-1",
      "lamp-2",
    ])
    expect(asked).toEqual(["lamp", "ocean"])
    expect(recallPool(["lamp"], 5, 0, recall)).toEqual([])
    expect(recallPool([], 5, 3, recall)).toEqual([])
  })
})

describe("memory recall: many cues in one call", () => {
  test("a memory found by two cues is recalled once", () => {
    const memory = testMemory()
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })

    const hits = memory.recall(["lamp", "flickered"], 5)
    const ids = hits.map((entry) => entry.id)

    expect(ids).toHaveLength(new Set(ids).size)
    expect(ids).toHaveLength(1)
  })

  test("disjoint cues each surface their own memory", () => {
    const memory = testMemory()
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })
    memory.writeEpisode({ summary: "the ocean roared", ts: "2026-12-19T10:00:00.000Z" })

    const hits = memory.recall(["lamp", "ocean"], 5)
    const texts = hits.map((entry) => entry.text)

    expect(texts).toContain("the lamp flickered")
    expect(texts).toContain("the ocean roared")
  })

  test("an empty cue list recalls nothing, and k bounds the pool", () => {
    const memory = testMemory()
    for (let index = 0; index < 10; index++) {
      memory.writeEpisode({ summary: `lamp memory ${index}`, ts: "2026-12-19T10:00:00.000Z" })
    }

    expect(memory.recall([], 5)).toEqual([])
    expect(memory.recall([""], 5)).toEqual([])
    expect(memory.recall(["lamp"], 3)).toHaveLength(3)
  })
})
