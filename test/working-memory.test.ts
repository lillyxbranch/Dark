import { describe, expect, test } from "bun:test"
import { makeMemory, type Memory } from "../src/memory/memory"
import { attend } from "../src/brain/attention"
import { momentAt } from "../src/brain/moment"
import {
  MAX_THREADS,
  assembleWorkingMemory,
  renderWorkingMemory,
  type WorkingMemory,
} from "../src/brain/working-memory"
import { identityCard, initialDrives } from "../src/self/identity"

const NOW = new Date("2026-12-19T12:00:00.000Z")

const moment = momentAt({ worldBeat: 12, localBeat: 5, wall: NOW })

const assemble = (memory: Memory, overrides: { inbox?: string[]; cues?: string[] } = {}): WorkingMemory =>
  assembleWorkingMemory({
    identity: identityCard,
    drives: initialDrives,
    moment,
    inbox: overrides.inbox ?? [],
    cues: overrides.cues ?? [],
    memory,
  })

describe("working memory: what I wake up already perceiving", () => {
  test("carries the moment, how I feel, open loops, today's page, recalls and what is in front of me", () => {
    const memory = makeMemory({ now: () => NOW })
    memory.openThread({ title: "watch the door", summary: "nothing came through yet" })
    memory.writeDayPage({ day: "2026-12-19", page: "A quiet day; I listened to the room." })
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })

    const text = renderWorkingMemory(
      assemble(memory, { inbox: ["a message arrived"], cues: ["lamp"] }),
    )

    expect(text).toContain("I am Vigil")
    expect(text).toContain("## This moment")
    expect(text).toContain("World beat 12, local beat 5")
    expect(text).toContain("2026-12-19")
    expect(text).toContain("## How I feel")
    expect(text).toContain("curiosity 0.70")
    expect(text).toContain("## Open loops")
    expect(text).toContain("watch the door")
    expect(text).toContain("nothing came through yet")
    expect(text).toContain("## Today")
    expect(text).toContain("A quiet day; I listened to the room.")
    expect(text).toContain("## What comes to mind")
    expect(text).toContain("the lamp flickered")
    expect(text).toContain("## In front of me")
    expect(text).toContain("a message arrived")
  })

  test("attached parts add their sections in order, after today's page", () => {
    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory: makeMemory({ now: () => NOW }),
        sections: [
          { key: "weather", order: 2, render: () => "## Weather\nIt is raining." },
          { key: "mood", order: 1, render: () => "## Mood\nCalm." },
          { key: "quiet", order: 3, render: () => "   " },
        ],
      }),
    )

    expect(text).toContain("## Mood")
    expect(text).toContain("## Weather")
    expect(text.indexOf("## Today")).toBeLessThan(text.indexOf("## Mood"))
    expect(text.indexOf("## Mood")).toBeLessThan(text.indexOf("## Weather"))
  })

  test("an empty mind renders without inventing memories", () => {    const text = renderWorkingMemory(assemble(makeMemory({ now: () => NOW })))

    expect(text).toContain("Nothing is open.")
    expect(text).toContain("No page for today yet.")
    expect(text).not.toContain("## What comes to mind")
    expect(text).not.toContain("## In front of me")
    expect(text).not.toContain("## Who I am")
  })

  test("pins my current self-model as who I am, before the world", () => {
    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory: makeMemory({ now: () => NOW }),
        selfModel: { version: 3, text: "I am learning to be patient.", createdAt: "2026-12-19T10:00:00.000Z" },
      }),
    )

    expect(text).toContain("## Who I am")
    expect(text).toContain("I am learning to be patient.")
    expect(text.indexOf("## Who I am")).toBeLessThan(text.indexOf("## My world"))
  })

  test("is bounded: only the most recent loops and a handful of recalls make it in", () => {
    const memory = makeMemory({ now: () => NOW })
    for (let index = 0; index < MAX_THREADS + 5; index++) {
      memory.openThread({ title: `thread ${index}` })
    }
    for (let index = 0; index < 10; index++) {
      memory.writeEpisode({ summary: `lamp memory ${index}`, ts: "2026-12-19T10:00:00.000Z" })
    }

    const working = assemble(memory, { cues: ["lamp"] })

    expect(working.threads).toHaveLength(MAX_THREADS)
    expect(working.recalls.length).toBeLessThanOrEqual(5)
  })

  test("a memory found by two cues is recalled once", () => {
    const memory = makeMemory({ now: () => NOW })
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })

    const working = assemble(memory, { cues: ["lamp", "flickered"] })
    const ids = working.recalls.map((hit) => hit.id)

    expect(ids).toHaveLength(new Set(ids).size)
    expect(ids).toHaveLength(1)
  })
})

describe("working memory: how I feel right now", () => {
  test("each drive is shown with its level and a felt word, and the loudest is named", () => {
    const text = renderWorkingMemory(assemble(makeMemory({ now: () => NOW })))

    expect(text).toContain("## How I feel right now")
    expect(text).toContain("curiosity 0.70 (aching)")
    expect(text).toContain("energy 0.90 (burning)")
    expect(text).toContain("social 0.20 (quiet)")
    expect(text).toContain("What pulls at me most: energy.")
  })
})

describe("working memory: what I attend to", () => {
  test("with no goals yet there is nothing to attend", () => {
    const text = renderWorkingMemory(assemble(makeMemory({ now: () => NOW })))

    expect(text).toContain("## What I am attending to\nNothing yet.")
  })

  test("an input that is about nothing I carry is shown cutting in, with no goal to show", () => {
    const memory = makeMemory({ now: () => NOW })
    const attention = attend({
      goals: [],
      drives: { ...initialDrives, curiosity: 0.9 },
      at: NOW,
      inbox: ["I wonder about the dark"],
    })

    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory,
        attention,
      }),
    )

    expect(text).toContain('"I wonder about the dark" cut in.')
    expect(text).toContain("It is not about anything I carry.")
  })

  test("goals carry their score next to them in the list", () => {
    const memory = makeMemory({ now: () => NOW })
    memory.openThread({ title: "count the lamps" })
    const attention = attend({ goals: memory.openLoops(), drives: initialDrives, at: NOW })

    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory,
        attention,
      }),
    )

    expect(text).toMatch(/count the lamps \(\d+\.\d\d\)/)
  })
})
