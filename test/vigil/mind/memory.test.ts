import { describe, expect, test } from "bun:test"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"

describe("memory: episodes", () => {
  test("an episode written to memory can be recalled by a keyword", () => {
    const memory = makeMemory()

    const episode = memory.writeEpisode({ summary: "Watched a volcano erupt", importance: 8 })

    const hits = memory.recall("volcano", 5)
    expect(hits.map((hit) => hit.id)).toEqual([episode.id])
    expect(hits[0]?.type).toBe("episode")
  })

  test("among matching episodes, the more important one ranks first", () => {
    const memory = makeMemory({ now: () => new Date("2026-12-19T12:00:00.000Z") })
    memory.writeEpisode({ summary: "volcano low", importance: 2 })
    memory.writeEpisode({ summary: "volcano high", importance: 9 })

    const hits = memory.recall("volcano", 5)
    expect(hits.map((hit) => hit.text)).toEqual(["volcano high", "volcano low"])
  })
})

describe("memory: notes", () => {
  test("a note can be recalled by its text", () => {
    const memory = makeMemory()
    const note = memory.writeNote({ kind: "fact", subject: "the sun", text: "The sun is a star" })

    const hits = memory.recall("star", 5)
    expect(hits.map((hit) => hit.id)).toEqual([note.id])
    expect(hits[0]?.type).toBe("note")
  })

  test("a changed belief closes the old note, links it to its replacement and stops recalling it", () => {
    const memory = makeMemory({ now: () => new Date("2026-12-19T12:00:00.000Z") })
    const first = memory.writeNote({ kind: "fact", subject: "vigil.name", text: "My name is Vigil" })
    const second = memory.writeNote({ kind: "fact", subject: "vigil.name", text: "My name is Vigil the Bold" })

    const about = memory.rememberAbout("vigil.name")
    expect(about.current.map((note) => note.id)).toEqual([second.id])
    expect(about.history.map((note) => note.id)).toEqual([first.id])
    expect(about.history[0]?.validTo).not.toBeNull()
    expect(about.links).toContainEqual({ from: first.id, to: second.id, rel: "supersedes" })

    expect(memory.recall("Vigil", 10).map((hit) => hit.id)).not.toContain(first.id)
  })
})

describe("memory: touch", () => {
  test("touching a fading memory strengthens it and brings it back to the front", () => {
    let at = new Date("2026-12-01T12:00:00.000Z")
    const memory = makeMemory({ now: () => at })
    const old = memory.writeEpisode({ summary: "volcano old", importance: 5 })
    at = new Date("2026-12-19T12:00:00.000Z")
    memory.writeEpisode({ summary: "volcano fresh", importance: 5 })

    expect(memory.recall("volcano", 5)[0]?.id).not.toBe(old.id)

    const touched = memory.touch(old.id)
    if (touched?.type !== "episode") throw new Error("expected an episode")
    expect(touched.accessCount).toBe(1)
    expect(memory.recall("volcano", 5)[0]?.id).toBe(old.id)
  })

  test("strength gains diminish with each touch", () => {
    const memory = makeMemory()
    const episode = memory.writeEpisode({ summary: "volcano", importance: 5 })
    const first = memory.touch(episode.id)
    const second = memory.touch(episode.id)
    if (first?.type !== "episode" || second?.type !== "episode") throw new Error("expected episodes")

    const firstGain = first.strength - episode.strength
    const secondGain = second.strength - first.strength
    expect(firstGain).toBeGreaterThan(0)
    expect(secondGain).toBeGreaterThan(0)
    expect(secondGain).toBeLessThan(firstGain)
  })

  test("touching an unknown memory is a no-op", () => {
    const memory = makeMemory()
    expect(memory.touch("episode:999")).toBeNull()
  })
})

describe("memory: threads", () => {
  test("open loops are the unfinished threads, most recently touched first", () => {
    let at = new Date("2026-12-19T10:00:00.000Z")
    const memory = makeMemory({ now: () => at })
    const inbox = memory.openThread({ title: "watch the inbox" })
    at = new Date("2026-12-19T11:00:00.000Z")
    const volcano = memory.openThread({ title: "understand the volcano" })

    expect(memory.openLoops().map((thread) => thread.id)).toEqual([volcano.id, inbox.id])

    memory.updateThread(volcano.id, { status: "done" })
    expect(memory.openLoops().map((thread) => thread.id)).toEqual([inbox.id])
  })

  test("a thread carries its summary and updates as work continues", () => {
    const memory = makeMemory()
    const thread = memory.openThread({ title: "watch the inbox" })
    expect(thread.status).toBe("open")

    const updated = memory.updateThread(thread.id, { summary: "read three notes" })
    expect(updated?.summary).toBe("read three notes")
    expect(memory.openLoops()[0]?.summary).toBe("read three notes")
  })

  test("touching a thread moves it to the front of the open loops", () => {
    let at = new Date("2026-12-19T10:00:00.000Z")
    const memory = makeMemory({ now: () => at })
    const first = memory.openThread({ title: "first" })
    at = new Date("2026-12-19T11:00:00.000Z")
    memory.openThread({ title: "second" })

    at = new Date("2026-12-19T12:00:00.000Z")
    const touched = memory.touch(first.id)
    expect(touched?.type).toBe("thread")
    expect(memory.openLoops()[0]?.id).toBe(first.id)
  })
})

describe("memory: day pages", () => {
  test("episodes accrue into their day and a written page reads back", () => {
    const memory = makeMemory({ now: () => new Date("2026-12-19T23:00:00.000Z") })
    memory.writeEpisode({ summary: "morning", ts: "2026-12-19T08:00:00.000Z" })
    memory.writeEpisode({ summary: "night", ts: "2026-12-19T22:00:00.000Z" })
    memory.writeEpisode({ summary: "other day", ts: "2026-12-18T22:00:00.000Z" })

    expect(memory.dayPage("2026-12-19")).toEqual({
      day: "2026-12-19",
      page: "- morning\n- night",
      episodeCount: 2,
      consolidatedAt: null,
    })

    const consolidated = memory.writeDayPage({ day: "2026-12-19", page: "A day of two episodes." })
    expect(consolidated.episodeCount).toBe(2)
    expect(consolidated.consolidatedAt).toBe("2026-12-19T23:00:00.000Z")
    expect(memory.dayPage("2026-12-19")?.page).toBe("A day of two episodes.")
  })

  test("a day that never happened has no page", () => {
    const memory = makeMemory()
    expect(memory.dayPage("2026-12-18")).toBeNull()
  })
})

describe("memory: links", () => {
  test("a link between memories reads back through rememberAbout", () => {
    const memory = makeMemory()
    const note = memory.writeNote({ kind: "concept", subject: "volcano", text: "A volcano erupts" })
    const episode = memory.writeEpisode({ summary: "Saw a volcano" })

    memory.link(episode.id, note.id, "explains")

    expect(memory.rememberAbout("volcano").links).toContainEqual({
      from: episode.id,
      to: note.id,
      rel: "explains",
    })
  })

  test("unlinked note pairs are newest first and skip a linked pair in either direction, whatever its relation", () => {
    const memory = makeMemory()
    const first = memory.writeNote({ kind: "fact", subject: "one", text: "The first" })
    const second = memory.writeNote({ kind: "fact", subject: "two", text: "The second" })
    const third = memory.writeNote({ kind: "fact", subject: "three", text: "The third" })
    memory.link(third.id, first.id, "duplicate")

    expect(memory.recentNotes(10).map((note) => note.id)).toEqual([third.id, second.id, first.id])
    expect(memory.unlinkedNotePairs(10)).toEqual([
      { from: second.id, to: third.id },
      { from: first.id, to: second.id },
    ])
  })
})

describe("memory: hybrid recall", () => {
  // A toy embedder with two semantic axes, so synonyms land together without
  // sharing any word with the query.
  const embed = (text: string): number[] => {
    const words = new Set(text.toLowerCase().match(/[a-z]+/g) ?? [])
    const axis = (lexicon: readonly string[]) => (lexicon.some((word) => words.has(word)) ? 1 : 0)
    return [axis(["cat", "feline", "nap", "keyboard"]), axis(["volcano", "erupt", "lava", "mountain"])]
  }

  test("vector similarity surfaces a memory with no keyword overlap", () => {
    const memory = makeMemory({ embed })
    memory.writeEpisode({ summary: "A cat slept on the keyboard" })

    const hits = memory.recall("feline", 3)
    expect(hits.map((hit) => hit.text)).toEqual(["A cat slept on the keyboard"])
  })

  test("a memory found by both keyword and vector outranks one found only by vector", () => {
    const memory = makeMemory({ embed })
    memory.writeEpisode({ summary: "volcano erupts" })
    memory.writeEpisode({ summary: "lava mountain" })

    const hits = memory.recall("volcano", 5)
    expect(hits.map((hit) => hit.text)).toEqual(["volcano erupts", "lava mountain"])
  })

  test("a superseded note is not recalled, even when its vector still matches", () => {
    const memory = makeMemory({ embed })
    const first = memory.writeNote({ kind: "fact", subject: "sun", text: "The sun is a planet" })
    memory.writeNote({ kind: "fact", subject: "sun", text: "The sun is a star" })

    expect(memory.recall("planet", 5).map((hit) => hit.id)).not.toContain(first.id)
  })

  test("a named embedder descriptor takes precedence over bare embed", () => {
    const memory = makeMemory({
      embed: () => [0, 0],
      embedder: { id: "toy-2d", dimensions: 2, embed },
    })
    memory.writeEpisode({ summary: "A cat slept on the keyboard" })

    const hits = memory.recall("feline", 3)
    expect(hits.map((hit) => hit.text)).toEqual(["A cat slept on the keyboard"])
  })

  test("recall treats query syntax as text instead of failing", () => {
    const memory = makeMemory()
    memory.writeEpisode({ summary: "a quiet day" })
    expect(() => memory.recall('"unbalanced AND OR NEAR(day', 5)).not.toThrow()
    expect(memory.recall("quiet", 5)).toHaveLength(1)
  })
})

describe("memory: limits and gathering", () => {
  test("recall returns at most k results and nothing for an unknown query", () => {
    const memory = makeMemory()
    memory.writeEpisode({ summary: "volcano one" })
    memory.writeEpisode({ summary: "volcano two" })
    memory.writeEpisode({ summary: "volcano three" })

    expect(memory.recall("volcano", 2)).toHaveLength(2)
    expect(memory.recall("glacier", 5)).toEqual([])
    expect(memory.recall("volcano", 0)).toEqual([])
  })

  test("rememberAbout gathers the entity's notes, episodes and links", () => {
    const memory = makeMemory()
    const note = memory.writeNote({ kind: "fact", subject: "volcano", text: "A volcano erupts" })
    const episode = memory.writeEpisode({ summary: "Saw a volcano" })
    memory.link(episode.id, note.id, "explains")

    const about = memory.rememberAbout("volcano")
    expect(about.current.map((entry) => entry.id)).toEqual([note.id])
    expect(about.episodes.map((entry) => entry.id)).toEqual([episode.id])
    expect(about.links).toHaveLength(1)
  })

  test("the same link is stored once", () => {
    const memory = makeMemory()
    const note = memory.writeNote({ kind: "fact", subject: "volcano", text: "A volcano erupts" })
    const episode = memory.writeEpisode({ summary: "Saw a volcano" })

    memory.link(episode.id, note.id, "explains")
    memory.link(episode.id, note.id, "explains")

    expect(memory.rememberAbout("volcano").links).toHaveLength(1)
  })

  test("touching a note strengthens it with diminishing returns", () => {
    const memory = makeMemory()
    const note = memory.writeNote({ kind: "skill", subject: "breathing", text: "Breathe slowly" })

    const touched = memory.touch(note.id)
    if (touched?.type !== "note") throw new Error("expected a note")
    expect(touched.strength).toBeGreaterThan(note.strength)
    expect(touched.accessCount).toBe(1)
  })
})
