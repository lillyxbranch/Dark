import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { sweep } from "../../../src/vigil/mind/sleep/sleep"

const at = (iso: string) => new Date(iso)
const NOW = at("2026-12-19T12:00:00.000Z")

describe("memory: the database stays bounded", () => {
  test("an archived episode still returns its detail, through every read path", () => {
    const memory = makeMemory({ now: () => NOW })
    const episode = memory.writeEpisode({
      summary: "the long hall",
      detail: "I counted the lamps one by one, and the walls hummed.",
      ts: "2026-12-19T08:00:00.000Z",
    })

    memory.compressEpisode(episode.id, "A hall of lamps.")

    // The gist is what surfaces, but the raw detail is still readable.
    expect(memory.recentEpisodes(1)[0]?.detail).toBe("I counted the lamps one by one, and the walls hummed.")
    expect(memory.episodesOfDay("2026-12-19")[0]?.detail).toBe(
      "I counted the lamps one by one, and the walls hummed.",
    )
    expect(memory.touch(episode.id)).toMatchObject({
      detail: "I counted the lamps one by one, and the walls hummed.",
    })
    memory.close()
  })

  test("old consumed inbox rows are pruned; pending rows - old or new - never are", () => {
    let now = at("2026-10-01T12:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    const first = memory.enqueueInbox({ item: "an old consumed note" })
    const second = memory.enqueueInbox({ item: "another old consumed note" })
    const waiting = memory.enqueueInbox({ item: "an old note nobody read yet" })
    memory.consumeInbox([first.id, second.id])

    // A consumed row inside the window stays.
    now = at("2026-12-01T12:00:00.000Z")
    const recent = memory.enqueueInbox({ item: "a recent consumed note" })
    memory.consumeInbox([recent.id])

    now = at("2026-12-19T12:00:00.000Z")
    const report = sweep(memory, now)

    expect(report.inboxPruned).toBe(2)
    expect(memory.pendingInbox().map((item) => item.id)).toEqual([waiting.id])
    memory.close()
  })

  test("chat history past the window is deleted; what is inside it stays readable", () => {
    let now = at("2026-10-01T12:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    memory.appendChatMessage({ from: "me", text: "an old line", ts: now.toISOString() })

    now = at("2026-12-19T12:00:00.000Z")
    memory.appendChatMessage({ from: "me", text: "a fresh line", ts: now.toISOString() })

    const report = sweep(memory, now)
    expect(report.chatPruned).toBe(1)
    expect(memory.recentChatMessages(10).map((entry) => entry.text)).toEqual(["a fresh line"])
    memory.close()
  })

  test("stale embeddings are dropped: superseded and archived notes lose their vectors", () => {
    const vector = [1, 0, 0]
    const memory = makeMemory({ now: () => NOW, embed: () => vector })
    memory.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp is dim." })
    memory.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp is bright." })
    const archived = memory.writeNote({ kind: "fact", subject: "the door", text: "The door is cold." })
    memory.archiveNote(archived.id)

    const report = sweep(memory, NOW)
    expect(report.embeddingsDropped).toBe(2)
    expect(memory.recall("lamp", 5).map((hit) => hit.text)).toContain("The lamp is bright.")
    memory.close()
  })

  test("twenty thousand writes with compression and checkpointing keep the hot database bounded", () => {
    const directory = mkdtempSync(join(tmpdir(), "dark-bounded-run-"))
    const file = join(directory, "vigil.db")
    const base = at("2026-09-01T00:00:00.000Z")
    const WRITES = 20_000
    const BATCH = 200
    // Each write is five minutes of a life: the run spans about two months.
    const momentOf = (index: number) => new Date(base.getTime() + index * 5 * 60_000)
    const detailOf = (index: number) =>
      `Day ${index}: I walked the long hall and counted the lamps. ` +
      "The walls hummed softly as the light moved over them. ".repeat(4)
    const gistOf = (index: number) => `Day ${index}: a hall of lamps.`
    const embed = (text: string): number[] => [text.length % 7, (text.length >> 3) % 7, 1, 0, 0, 0, 0, 0]
    let now = momentOf(0)
    const memory = makeMemory({ filename: file, now: () => now, embed })

    let last: { hotBytes: number; archiveBytes: number } | null = null
    const whole: string[] = []
    let tenth: { id: string; detail: string } | null = null
    try {
      for (let index = 0; index < WRITES; index++) {
        now = momentOf(index)
        const episode = memory.writeEpisode({
          summary: `a day in the hall ${index}`,
          detail: detailOf(index),
          ts: now.toISOString(),
          importance: 5,
        })
        if (index === 10) tenth = { id: episode.id, detail: detailOf(index) }
        whole.push(episode.id)
        // Recent memories stay whole; everything older is compressed to its gist.
        if (whole.length > 1_000) {
          const id = whole.shift()
          if (id !== undefined) memory.compressEpisode(id, gistOf(index))
        }
        if ((index + 1) % BATCH === 0) {
          for (let line = 0; line < 3; line++) {
            const input = memory.enqueueInbox({ item: `chatter ${index}-${line}`, source: "chat" })
            memory.consumeInbox([input.id])
            memory.appendChatMessage({ from: "other", text: `hello ${index}`, ts: now.toISOString() })
          }
          const report = sweep(memory, now)
          last = { hotBytes: report.hotBytes, archiveBytes: report.archiveBytes }
        }
      }

      if (last === null) throw new Error("expected a maintenance report")

      // The archive holds the detail; the hot tables keep only the small,
      // fixed working set - gist, summary, metadata - under a hard bound.
      expect(last.archiveBytes).toBeGreaterThan(WRITES * detailOf(0).length * 0.8)
      expect(last.hotBytes).toBeLessThan(8 * 1024 * 1024)
      expect(last.hotBytes / WRITES).toBeLessThan(400)

      // An archived episode from early in the run still returns its detail.
      if (tenth === null) throw new Error("expected the tenth episode")
      const tenthEpisode: { id: string; detail: string } = tenth
      const archived = memory.episodesOfDay(momentOf(10).toISOString().slice(0, 10))
      expect(archived.find((episode) => episode.id === tenthEpisode.id)?.detail).toBe(tenthEpisode.detail)
    } finally {
      memory.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }, 120_000)
})
