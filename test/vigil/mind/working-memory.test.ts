import { describe, expect, test } from "bun:test"
import { makeMemory, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { attend } from "../../../src/vigil/mind/limbic/attention"
import { momentAt } from "../../../src/vigil/mind/rhythm/moment"
import {
  MAX_THREADS,
  assembleWorkingMemory,
  renderStableContext,
  renderVolatileMoment,
  renderWorkingMemory,
  type WorkingMemory,
} from "../../../src/vigil/mind/tick/working-memory"
import { identityCard, initialDrives } from "../../../src/vigil/mind/identity/card"
import { NOW, atMoment, testMemory } from "../../support/fixtures"


const moment = atMoment()

const assemble = (
  memory: Memory,
  overrides: { inbox?: (string | { readonly source: string; readonly text: string })[]; cues?: string[] } = {},
): WorkingMemory => {
  const inbox = (overrides.inbox ?? []).map((entry) =>
    typeof entry === "string" ? { source: "operator", text: entry } : entry,
  )
  return assembleWorkingMemory({
    identity: identityCard,
    drives: initialDrives,
    moment,
    inbox,
    memory,
    recalls: memory.recall([...inbox.map((entry) => entry.text), ...(overrides.cues ?? [])], 20),
  })
}

test("carries the recalls it is handed and never reaches into memory itself", () => {
  const guarded = {
    ...testMemory(),
    recall: () => {
      throw new Error("assembly must not recall")
    },
  }
  const working = assembleWorkingMemory({
    identity: identityCard,
    drives: initialDrives,
    moment,
    memory: guarded,
    recalls: [{ id: "episode:1", type: "episode", text: "the lamp flickered", score: 0.5 }],
  })

  expect(working.recalls.map((hit) => hit.text)).toEqual(["the lamp flickered"])
})

describe("working memory: what I wake up already perceiving", () => {
  test("carries the moment, how I feel, open loops, today's page, recalls and what is in front of me", () => {
    const memory = testMemory()
    memory.openThread({ title: "watch the door", summary: "nothing came through yet" })
    memory.writeDayPage({ day: "2026-12-19", page: "A quiet day; I listened to the room." })
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })

    const text = renderWorkingMemory(
      assemble(memory, { inbox: ["a message arrived"], cues: ["lamp"] }),
    )

    expect(text).toContain("I am Vigil")
    expect(text).toContain("## This moment")
    expect(text).toContain("I have woken 5 times before.")
    expect(text).toContain("2026-12-19")
    expect(text).toContain("## How I feel")
    expect(text).toContain("curiosity feels aching")
    expect(text).toContain("## On my mind")
    expect(text).toContain("watch the door")
    expect(text).toContain("a message arrived")
    expect(text).toContain("nothing came through yet")
    expect(text).toContain("## Today")
    expect(text).toContain("A quiet day; I listened to the room.")
    expect(text).toContain("## What comes to mind")
    expect(text).toContain("the lamp flickered")
    expect(text).toContain("## In front of me")
    expect(text).toContain("a message arrived")
  })

  test("groups typed perceptions by organ and keeps operator notes unlabeled", () => {
    const text = renderWorkingMemory(
      assemble(testMemory(), {
        inbox: [
          { source: "operator", text: "quiet note" },
          { source: "chat", text: "Nova: hello there" },
          { source: "memory", text: "Something half-forgotten returned." },
        ],
      }),
    )

    expect(text).toContain("- quiet note")
    expect(text).not.toContain("operator")
    expect(text).toContain("Chat:\n- Nova: hello there")
    expect(text).toContain("Memory:\n- Something half-forgotten returned.")
  })

  test("attached parts add their sections in order, after today's page", () => {
    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory: testMemory(),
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

  test("an empty mind renders without inventing memories", () => {    const text = renderWorkingMemory(assemble(testMemory()))

    expect(text).toContain("Nothing in particular.")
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
        memory: testMemory(),
        selfModel: { version: 3, text: "I am learning to be patient.", createdAt: "2026-12-19T10:00:00.000Z" },
      }),
    )

    expect(text).toContain("## Who I am")
    expect(text).toContain("I am learning to be patient.")
    expect(text.indexOf("## Who I am")).toBeLessThan(text.indexOf("## My world"))
  })

  test("is bounded: only the most recent loops and a handful of recalls make it in", () => {
    const memory = testMemory()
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
    const memory = testMemory()
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })

    const working = assemble(memory, { cues: ["lamp", "flickered"] })
    const ids = working.recalls.map((hit) => hit.id)

    expect(ids).toHaveLength(new Set(ids).size)
    expect(ids).toHaveLength(1)
  })
})

describe("working memory: how I feel right now", () => {
  test("each drive is shown in pure felt words without numeric meters, and the loudest is named", () => {
    const text = renderWorkingMemory(assemble(testMemory()))

    expect(text).toContain("## How I feel right now")
    expect(text).toContain("curiosity feels aching")
    expect(text).toContain("energy feels settled")
    expect(text).toContain("social feels quiet")
    expect(text).not.toContain("0.70")
    expect(text).not.toContain("0.90")
    expect(text).toContain("What pulls at me most: curiosity.")
  })
})

describe("working memory: what I attend to", () => {
  test("with no goals yet there is nothing to attend", () => {
    const text = renderWorkingMemory(assemble(testMemory()))

    expect(text).toContain("## What I am attending to\nNothing yet.")
  })

  test("active contradictions render in ## Tensions and clear when superseded", () => {
    const memory = testMemory()
    const a = memory.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is bright." })
    const b = memory.writeNote({ kind: "fact", subject: "lamp-night", text: "The lamp is dark." })
    memory.link(a.id, b.id, "contradicts")

    const before = renderWorkingMemory(assemble(memory))
    expect(before).toContain("## Tensions")
    expect(before).toContain("The lamp is bright.")
    expect(before).toContain("The lamp is dark.")

    // Resolving one note closes the old version and clears the tension.
    memory.writeNote({ kind: "fact", subject: "lamp", text: "The lamp is dim at night." })
    const after = renderWorkingMemory(assemble(memory))
    expect(after).not.toContain("## Tensions")
  })

  test("recent valence trend and focus stagnation appear in working memory", () => {
    const memory = testMemory()
    memory.writeEpisode({ summary: "One.", valence: -0.6 })
    memory.writeEpisode({ summary: "Two.", valence: 0.4 })
    memory.writeEpisode({ summary: "Three.", valence: 0.8 })
    memory.openThread({ title: "Map the room", summary: "Still mapping" })
    const attention = attend({ goals: memory.openLoops(), drives: initialDrives, at: NOW })

    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory,
        attention,
        focusStreak: 5,
      }),
    )

    expect(text).toContain("Lately things have felt lighter.")
    expect(text).toContain("I have been circling this for a while now.")
  })

  test("stable context excludes per-beat volatile fields so prefix caching hits cleanly", () => {
    const memory = testMemory()
    memory.writeNote({ kind: "reflection", subject: "still on my mind", text: "Check the lamp first." })
    const working = assemble(memory, { inbox: [{ source: "chat", text: "Nova: hi" }] })

    const stable = renderStableContext(working)
    const volatile = renderVolatileMoment(working)

    expect(stable).toContain("I am Vigil")
    expect(stable).not.toContain("## This moment")
    expect(stable).not.toContain("## How I feel right now")
    expect(volatile).toContain("## Still on my mind")
    expect(volatile).toContain("Check the lamp first.")
    expect(volatile).toContain("Chat:\n- Nova: hi")
  })

  test("an input that is about nothing I carry is shown cutting in, with no goal to show", () => {
    const memory = testMemory()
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

  test("open loops render cleanly without numeric dashboard scores", () => {
    const memory = testMemory()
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

    expect(text).toContain("- count the lamps")
    expect(text).not.toMatch(/count the lamps \(\d+\.\d\d\)/)
  })
})
