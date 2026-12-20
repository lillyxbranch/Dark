import { describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"

const at = (iso: string) => new Date(iso)

describe("memory: days waiting to be slept over", () => {
  test("a day waits until its page is written, and a written day is final", () => {
    let now = at("2026-12-19T10:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    memory.writeEpisode({ summary: "morning", ts: "2026-12-19T08:00:00.000Z" })
    memory.writeEpisode({ summary: "yesterday", ts: "2026-12-18T22:00:00.000Z" })

    expect(memory.unconsolidatedDays()).toEqual(["2026-12-18", "2026-12-19"])

    memory.writeDayPage({ day: "2026-12-19", page: "The day I found the lamp." })
    expect(memory.unconsolidatedDays()).toEqual(["2026-12-18"])

    now = at("2026-12-19T23:00:00.000Z")
    memory.writeEpisode({ summary: "night", ts: "2026-12-19T22:30:00.000Z" })
    // New episodes do not reopen a day that was already written up.
    expect(memory.unconsolidatedDays()).toEqual(["2026-12-18"])
  })

  test("a day's episodes read back in order and written pages list oldest first", () => {
    const memory = makeMemory({ now: () => at("2026-12-19T23:00:00.000Z") })
    memory.writeEpisode({ summary: "morning", ts: "2026-12-19T08:00:00.000Z" })
    memory.writeEpisode({ summary: "night", ts: "2026-12-19T22:00:00.000Z" })
    memory.writeEpisode({ summary: "yesterday", ts: "2026-12-18T22:00:00.000Z" })
    memory.writeDayPage({ day: "2026-12-19", page: "A day." })
    memory.writeDayPage({ day: "2026-12-18", page: "The day before." })

    expect(memory.episodesOfDay("2026-12-19").map((episode) => episode.summary)).toEqual([
      "morning",
      "night",
    ])
    expect(memory.episodesOfDay("2026-12-17")).toEqual([])
    expect(memory.dayPages().map((page) => page.day)).toEqual(["2026-12-18", "2026-12-19"])
  })

  test("episodes build a running digest and a written page closes the day for good", () => {
    let now = at("2026-12-19T10:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    memory.writeEpisode({ summary: "morning", ts: "2026-12-19T08:00:00.000Z" })
    memory.writeEpisode({ summary: "noon", ts: "2026-12-19T12:00:00.000Z" })

    // While the day is lived its page grows a line per episode, with no model.
    expect(memory.dayPage("2026-12-19")?.page).toBe("- morning\n- noon")
    expect(memory.dayPage("2026-12-19")?.consolidatedAt).toBeNull()

    const written = memory.writeDayPage({ day: "2026-12-19", page: "The day of the lamp." })
    expect(written.page).toBe("The day of the lamp.")
    expect(written.consolidatedAt).toBe("2026-12-19T10:00:00.000Z")

    // A late episode still lands in memory, but a closed day's page is final.
    now = at("2026-12-19T23:00:00.000Z")
    memory.writeEpisode({ summary: "night", ts: "2026-12-19T22:30:00.000Z" })
    expect(memory.dayPage("2026-12-19")?.page).toBe("The day of the lamp.")
    expect(memory.dayPage("2026-12-19")?.episodeCount).toBe(3)
    expect(memory.unconsolidatedDays()).toEqual([])

    memory.writeDayPage({ day: "2026-12-19", page: "Another telling." })
    expect(memory.dayPage("2026-12-19")?.page).toBe("The day of the lamp.")
  })

  test("a page written from a stale episode set is refused, and the next one closes the day", () => {
    const memory = makeMemory({ now: () => at("2026-12-20T00:00:00.000Z") })
    const first = memory.writeEpisode({ summary: "morning", ts: "2026-12-19T08:00:00.000Z" })
    const second = memory.writeEpisode({ summary: "night", ts: "2026-12-19T22:00:00.000Z" })

    // The page was written from the morning only: refusing it keeps the digest
    // rather than closing the day over an episode it never saw.
    const stale = memory.writeDayPage({ day: "2026-12-19", page: "Only the morning.", through: first.id })
    expect(stale.consolidatedAt).toBeNull()
    expect(stale.page).toBe("- morning\n- night")

    const written = memory.writeDayPage({ day: "2026-12-19", page: "The whole day.", through: second.id })
    expect(written.consolidatedAt).not.toBeNull()
    expect(written.page).toBe("The whole day.")
  })
})

describe("memory: distillation", () => {
  test("episodes stay undistilled until marked, and marking is idempotent", () => {
    const memory = makeMemory({ now: () => at("2026-12-19T12:00:00.000Z") })
    const first = memory.writeEpisode({ summary: "the lamp was dim" })
    const second = memory.writeEpisode({ summary: "the door was cold" })
    const third = memory.writeEpisode({ summary: "the window was open" })

    expect(memory.undistilledEpisodes(10).map((episode) => episode.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ])
    expect(memory.undistilledEpisodes(2)).toHaveLength(2)

    expect(memory.markDistilled([first.id, "episode:999"])).toBe(1)
    expect(memory.undistilledEpisodes(10).map((episode) => episode.id)).toEqual([second.id, third.id])

    // Marking again neither counts nor moves the original timestamp.
    const stamped = memory.undistilledEpisodes(10)[0]
    if (stamped === undefined) throw new Error("expected an episode")
    memory.markDistilled([second.id])
    const distilled = memory.episodesOfDay(stamped.day).find((episode) => episode.id === second.id)
    expect(distilled?.distilledAt).not.toBeNull()
    expect(memory.markDistilled([second.id])).toBe(0)
  })
})

describe("memory: compression to gist", () => {
  test("a fading episode keeps its row and gains a gist instead of being deleted", () => {
    const memory = makeMemory({ now: () => at("2026-12-19T12:00:00.000Z") })
    const episode = memory.writeEpisode({
      summary: "I watched the volcano erupt",
      detail: "Smoke curled over the ridge for a long time before the lava came.",
    })

    const compressed = memory.compressEpisode(episode.id, "Volcano erupted; smoke, then lava.")
    expect(compressed?.gist).toBe("Volcano erupted; smoke, then lava.")
    expect(compressed?.compressedAt).toBe("2026-12-19T12:00:00.000Z")
    expect(compressed?.summary).toBe("I watched the volcano erupt")

    // Still there, still findable - what surfaces is now the gist.
    expect(memory.dayPage("2026-12-19")?.episodeCount).toBe(1)
    const hits = memory.recall("volcano", 5)
    expect(hits.map((hit) => hit.id)).toEqual([episode.id])
    expect(hits[0]?.text).toBe("Volcano erupted; smoke, then lava.")

    // Compressing twice changes nothing.
    const twice = memory.compressEpisode(episode.id, "another gist")
    expect(twice?.gist).toBe("Volcano erupted; smoke, then lava.")
  })

  test("only episodes can be compressed", () => {
    const memory = makeMemory()
    const note = memory.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is dim" })

    expect(memory.compressEpisode(note.id, "gist")).toBeNull()
    expect(memory.compressEpisode("episode:999", "gist")).toBeNull()
  })
})

describe("memory: archiving notes", () => {
  test("an archived note is set aside, not deleted: out of recall and current notes, still readable", () => {
    const memory = makeMemory({ now: () => at("2026-12-19T12:00:00.000Z") })
    const note = memory.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp is dim" })
    const kept = memory.writeNote({ kind: "fact", subject: "the door", text: "The door is cold" })

    expect(memory.currentNotes().map((entry) => entry.id)).toEqual([note.id, kept.id])

    const archived = memory.archiveNote(note.id)
    expect(archived?.archivedAt).toBe("2026-12-19T12:00:00.000Z")
    expect(memory.currentNotes().map((entry) => entry.id)).toEqual([kept.id])
    expect(memory.recall("lamp", 5)).toEqual([])

    // The belief is still there, just set aside: never current again.
    const about = memory.rememberAbout("the lamp")
    expect(about.current).toEqual([])
    expect(about.history.map((entry) => entry.id)).toEqual([note.id])
    expect(about.history[0]?.archivedAt).toBe("2026-12-19T12:00:00.000Z")

    expect(memory.archiveNote(note.id)?.archivedAt).toBe("2026-12-19T12:00:00.000Z")
    expect(memory.archiveNote("note:999")).toBeNull()
  })

  test("a lingering note from before the thought moved to harness state is archived, not deleted", () => {
    const dir = mkdtempSync(join(tmpdir(), "dark-linger-"))
    try {
      const file = join(dir, "vigil.db")
      const first = makeMemory({ filename: file, now: () => at("2026-12-19T12:00:00.000Z") })
      const note = first.writeNote({
        kind: "reflection",
        subject: "still on my mind",
        text: "Check the lamp first.",
      })
      first.close()

      // A room written before the archive migration is still on the old schema version.
      const raw = new Database(file)
      raw.run("PRAGMA user_version = 14")
      raw.close()

      const reopened = makeMemory({ filename: file, now: () => at("2026-12-19T12:00:00.000Z") })
      const about = reopened.rememberAbout("still on my mind")
      expect(about.current).toEqual([])
      expect(about.history.map((entry) => entry.id)).toEqual([note.id])
      expect(about.history[0]?.archivedAt).not.toBeNull()
      expect(reopened.recall("lamp check", 5)).toEqual([])
      reopened.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("memory: fading", () => {
  test("retention falls with age and rises with importance, and the most faded come first", () => {
    const now = at("2026-12-19T12:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    const old = memory.writeEpisode({
      summary: "an old ordinary day",
      ts: "2026-11-19T12:00:00.000Z",
      importance: 2,
    })
    const important = memory.writeEpisode({
      summary: "an old important day",
      ts: "2026-11-19T12:00:00.000Z",
      importance: 9,
    })
    const fresh = memory.writeEpisode({ summary: "just now", ts: "2026-12-19T12:00:00.000Z" })

    const fading = memory.fadingMemories(10)
    expect(fading.map((entry) => entry.id)).toEqual([old.id, important.id, fresh.id])
    expect(fading[0]?.retention).toBeLessThan(fading[1]?.retention ?? 0)
    expect(fading[2]?.retention).toBe(1)
    expect(fading[0]?.type).toBe("episode")
    expect(fading[0]?.importance).toBeCloseTo(0.2)
    expect(fading[0]?.compressed).toBe(false)
    expect(fading[0]?.archived).toBe(false)

    expect(memory.fadingMemories(1).map((entry) => entry.id)).toEqual([old.id])
  })

  test("the scan ranks by the same retention it reports: use cannot make a memory fade faster", () => {
    let now = at("2026-08-01T12:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    const recalled = memory.writeEpisode({ summary: "often recalled", importance: 5 })
    for (let count = 0; count < 10; count++) memory.touch(recalled.id)
    now = at("2026-11-29T12:00:00.000Z")
    const quiet = memory.writeEpisode({ summary: "never recalled", importance: 5 })
    now = at("2026-12-19T12:00:00.000Z")

    // The recalled memory is older, but use earns it slower fading: the
    // retention curve says it is the less faded of the two, and the scan must
    // order and limit by the retention it returns, not by a different curve.
    const fading = memory.fadingMemories(10)
    expect(fading.map((entry) => entry.id)).toEqual([recalled.id, quiet.id])
    expect(fading[0]?.retention ?? 1).toBeLessThan(fading[1]?.retention ?? 0)
    expect(memory.fadingMemories(1).map((entry) => entry.id)).toEqual([recalled.id])
  })

  test("a touched memory stops fading; notes fade too and carry their archived state", () => {
    const now = at("2026-12-19T12:00:00.000Z")
    const memory = makeMemory({ now: () => now })
    const episode = memory.writeEpisode({
      summary: "an old day",
      ts: "2026-11-01T12:00:00.000Z",
      importance: 5,
    })
    const note = memory.writeNote({ kind: "fact", subject: "old belief", text: "The lamp is dim" })
    memory.archiveNote(note.id)

    expect(memory.fadingMemories(10).map((entry) => entry.id)).toContain(note.id)
    const archivedEntry = memory.fadingMemories(10).find((entry) => entry.id === note.id)
    expect(archivedEntry?.archived).toBe(true)
    expect(archivedEntry?.type).toBe("note")

    const before = memory.fadingMemories(10).find((entry) => entry.id === episode.id)?.retention ?? 0
    memory.touch(episode.id)
    const after = memory.fadingMemories(10).find((entry) => entry.id === episode.id)?.retention ?? 0
    expect(after).toBeGreaterThan(before)
    expect(after).toBe(1)
  })
})
