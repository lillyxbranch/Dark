import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { retention, stabilityDays } from "../../../src/vigil/mind/memory/retrieval/ranking"
import { BEATS_PER_DAY } from "../../../src/vigil/mind/rhythm/moment"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const tenDaysLater = new Date(NOW.getTime() + 10 * 86_400_000)

const tempDatabase = (): { file: string; cleanup: () => void } => {
  const directory = mkdtempSync(join(tmpdir(), "dark-local-days-"))
  return { file: join(directory, "vigil.db"), cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

const retained = (memory: Memory, id: string): number =>
  memory.fadingMemories(100).find((entry) => entry.id === id)?.retention ?? 0

describe("memory: ages in local days", () => {
  test("47 beats is not yet a day; 48 is exactly one, and the wall clock no longer matters", () => {
    let beat = 0
    let now = NOW
    const memory = makeMemory({ now: () => now, localBeat: () => beat })
    const episode = memory.writeEpisode({ summary: "the lamp", importance: 5 })
    const stability = stabilityDays(0.5, 0)

    beat = BEATS_PER_DAY - 1
    expect(retained(memory, episode.id)).toBeGreaterThan(retention(1, stability))
    expect(retained(memory, episode.id)).toBeCloseTo(retention(47 / BEATS_PER_DAY, stability), 10)

    beat = BEATS_PER_DAY
    expect(retained(memory, episode.id)).toBeCloseTo(Math.exp(-1 / stability), 10)
    const score = memory.recall("lamp", 1)[0]?.score

    // Ten wall days pass with the beat unchanged: no score moves.
    now = tenDaysLater
    expect(retained(memory, episode.id)).toBeCloseTo(Math.exp(-1 / stability), 10)
    expect(memory.recall("lamp", 1)[0]?.score).toBe(score)
  })

  test("a touch restarts the age at the beat it happened", () => {
    let beat = 10
    const memory = makeMemory({ now: () => NOW, localBeat: () => beat })
    const episode = memory.writeEpisode({ summary: "the lamp", importance: 5 })

    beat = 30
    memory.touch(episode.id)
    beat = 40
    // Ten beats since the touch, with the stability a first touch earns.
    expect(retained(memory, episode.id)).toBeCloseTo(retention(10 / BEATS_PER_DAY, stabilityDays(0.5, 1)), 10)
  })

  test("notes carry beats too", () => {
    let beat = 5
    const memory = makeMemory({ now: () => NOW, localBeat: () => beat })
    const note = memory.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is dim", strength: 0.5 })
    beat = 5 + BEATS_PER_DAY
    expect(retained(memory, note.id)).toBeCloseTo(Math.exp(-1 / stabilityDays(0.5, 0)), 10)
  })

  test("restarting on the same database keeps the beats", () => {
    const { file, cleanup } = tempDatabase()
    try {
      let beat = 0
      const first = makeMemory({ filename: file, now: () => NOW, localBeat: () => beat })
      const episode = first.writeEpisode({ summary: "the lamp", importance: 5 })
      first.close()

      beat = 12
      const second = makeMemory({ filename: file, now: () => NOW, localBeat: () => beat })
      expect(retained(second, episode.id)).toBeCloseTo(
        retention(12 / BEATS_PER_DAY, stabilityDays(0.5, 0)),
        10,
      )
      second.close()
    } finally {
      cleanup()
    }
  })

  test("a pre-migration row with no beat recalls through its wall timestamp without crashing", () => {
    const { file, cleanup } = tempDatabase()
    try {
      // Written with no beat clock: exactly the shape a row from before the
      // migration has once the new columns exist, only null.
      const legacy = makeMemory({ filename: file, now: () => NOW })
      const episode = legacy.writeEpisode({
        summary: "the lamp",
        ts: "2026-12-09T12:00:00.000Z",
        importance: 5,
      })
      legacy.close()

      let beat = 0
      const memory = makeMemory({ filename: file, now: () => NOW, localBeat: () => beat })
      beat = 100
      expect(() => memory.recall("lamp", 5)).not.toThrow()
      expect(memory.recall("lamp", 5).map((hit) => hit.id)).toEqual([episode.id])
      // Its age is estimated from the wall clock: ten days since it was written.
      expect(retained(memory, episode.id)).toBeCloseTo(retention(10, stabilityDays(0.5, 0)), 10)
      memory.close()
    } finally {
      cleanup()
    }
  })
})
