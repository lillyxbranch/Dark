import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeEmbedding } from "../../../src/vigil/mind/memory/retrieval/embedding"
import * as embeddingModule from "../../../src/vigil/mind/memory/retrieval/embedding"
import * as rankingModule from "../../../src/vigil/mind/memory/retrieval/ranking"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { closeMemoryDatabase, openMemoryDatabase } from "../../../src/vigil/mind/memory/store/schema"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const BEAT = 4800

/** A cue the keyword index never matches, so only the vector path can answer it. */
const VECTOR_CUE = "feline"
const vectorOf = (text: string): number[] => [text === VECTOR_CUE ? 1 : 0, text === VECTOR_CUE ? 0 : 1, 0, 0]

const EPISODES = 10_000

describe("memory: recall cost", () => {
  let directory = ""
  let file = ""

  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "dark-recall-cost-"))
    file = join(directory, "memory.db")
    const db = openMemoryDatabase(file)
    const insertEpisode = db.prepare(`
      INSERT INTO episodes (ts, day, kind, summary, detail, embedding, importance, valence, strength, last_access, local_beat, last_access_beat)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertNote = db.prepare(`
      INSERT INTO notes (created, updated, kind, subject, text, embedding, strength, valid_from, valid_to, source_ids, last_access, local_beat, last_access_beat)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const at = (beatsAgo: number) => new Date(NOW.getTime() - beatsAgo * 30 * 60_000).toISOString()
    db.transaction(() => {
      for (let index = 0; index < EPISODES; index++) {
        // Even row ids point at the query vector; odd ones are orthogonal.
        const vector = (index + 1) % 2 === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0]
        insertEpisode.run(
          at(index),
          "2026-12-19",
          "journal",
          `memory number ${index}`,
          `detail ${index}`,
          encodeEmbedding(vector),
          5,
          0,
          0.5,
          at(index),
          BEAT - index,
          BEAT - index,
        )
      }
      // One note older than every episode: fading must merge both tables.
      insertNote.run(
        at(EPISODES + 1),
        at(EPISODES + 1),
        "fact",
        "oldest",
        "the oldest thing I know",
        encodeEmbedding([0, 0, 1, 0]),
        0.5,
        at(EPISODES + 1),
        null,
        "[]",
        at(EPISODES + 1),
        BEAT - EPISODES - 1,
        BEAT - EPISODES - 1,
      )
    })()
    closeMemoryDatabase(db)
  }, 30_000)

  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  test("one recall over 10,000 embedded episodes decodes at most the candidate limit", () => {
    const memory = makeMemory({ filename: file, now: () => NOW, localBeat: () => BEAT, embed: vectorOf })
    const decode = spyOn(embeddingModule, "decodeEmbedding")
    try {
      const hits = memory.recall(VECTOR_CUE, 5)
      expect(hits).toHaveLength(5)
      for (const hit of hits) {
        const rowId = Number(hit.id.split(":")[1])
        expect(rowId % 2).toBe(0)
      }
      expect(decode.mock.calls.length).toBeLessThanOrEqual(50)
    } finally {
      decode.mockRestore()
      memory.close()
    }
  })

  test("a fading scan over 10,000 rows orders and limits in SQL, building only what it returns", () => {
    const memory = makeMemory({ filename: file, now: () => NOW, localBeat: () => BEAT })
    const measure = spyOn(rankingModule, "retention")
    try {
      const fading = memory.fadingMemories(5)
      expect(fading.map((entry) => entry.id)).toEqual([
        "note:1",
        "episode:10000",
        "episode:9999",
        "episode:9998",
        "episode:9997",
      ])
      expect(measure.mock.calls.length).toBe(5)
    } finally {
      measure.mockRestore()
      memory.close()
    }
  })

  test("recall's statements never select detail, and fading pushes its limit into SQL", () => {
    const original = Database.prototype.prepare
    const seen: { sql: string; columns: readonly string[] }[] = []
    Database.prototype.prepare = function (this: Database, sql: string) {
      const statement = original.call(this, sql)
      seen.push({ sql: String(sql), columns: statement.columnNames })
      return statement
    } as typeof original
    const memory = (() => {
      try {
        return makeMemory({ filename: file, now: () => NOW, localBeat: () => BEAT, embed: vectorOf })
      } finally {
        Database.prototype.prepare = original
      }
    })()
    try {
      const recallStatements = seen.filter(({ sql }) =>
        /episodes_fts|notes_fts|embedding IS NOT NULL|UNION ALL/.test(sql),
      )
      // Both keyword searches, both embeddable scans and the fading scan.
      expect(recallStatements.length).toBeGreaterThanOrEqual(5)
      for (const statement of recallStatements) expect(statement.columns).not.toContain("detail")
      const fading = seen.filter(({ sql }) => /ORDER BY age_days/.test(sql))
      expect(fading).toHaveLength(1)
      expect(fading[0]?.sql).toMatch(/LIMIT \?/)
    } finally {
      memory.close()
    }
  })

  test("a cue is embedded once, however many recalls it serves", () => {
    let embeds = 0
    const embed = (text: string): number[] => {
      embeds += 1
      return vectorOf(text)
    }
    const memory = makeMemory({ embed })
    try {
      memory.writeEpisode({ summary: "A cat slept on the keyboard" })
      embeds = 0
      memory.recall(VECTOR_CUE, 3)
      memory.recall(VECTOR_CUE, 3)
      expect(embeds).toBe(1)
      memory.recall("canine", 3)
      expect(embeds).toBe(2)
    } finally {
      memory.close()
    }
  })
})
