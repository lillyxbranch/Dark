import { describe, expect, test } from "bun:test"
import { makeMemory } from "../src/memory/memory"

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
