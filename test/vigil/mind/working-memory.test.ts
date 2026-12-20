import { describe, expect, test } from "bun:test"
import { makeComputer } from "../../../src/vigil/body/computer/computer"
import { makeMemory, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { attend } from "../../../src/vigil/mind/limbic/attention"
import { BEATS_PER_DAY, localDayName, momentAt } from "../../../src/vigil/mind/rhythm/moment"
import { TIME_BELIEF_STATE_KEY, encodeTimeBelief } from "../../../src/vigil/mind/rhythm/daylight"
import {
  MAX_THREADS,
  assembleWorkingMemory,
  renderStableContext,
  renderVolatileMoment,
  renderWorkingMemory,
  type WorkingMemory,
} from "../../../src/vigil/mind/tick/working-memory"
import { identityCard, initialDrives } from "../../../src/vigil/mind/identity/card"
import { LINGER_STATE_KEY } from "../../../src/vigil/mind/tick/tools"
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
    // Time is qualitative and fresh: light and a fuzzy stretch, never the date.
    expect(text).toContain("The light in the room is")
    expect(text).toMatch(/A short while has passed|Not long has gone by|The last moment is close behind me/)
    expect(text).not.toContain("2026-12-19")
    expect(text).not.toContain("woken 5 times")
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

  test("the circling line belongs to the goal actually held, not one attention just moved to", () => {
    const memory = testMemory()
    const stale = memory.openThread({ title: "Map the room" })
    memory.openThread({ title: "Learn the lamp" })
    const attention = attend({
      goals: memory.openLoops(),
      drives: initialDrives,
      at: NOW,
      carried: stale,
      focusStreak: 10,
    })

    const text = renderWorkingMemory(
      assembleWorkingMemory({
        identity: identityCard,
        drives: initialDrives,
        moment,
        memory,
        attention,
        focusStreak: 10,
      }),
    )

    expect(attention.focus?.id).not.toBe(stale.id)
    expect(text).not.toContain("I have been circling this for a while now.")
  })

  test("stable context excludes per-beat volatile fields so prefix caching hits cleanly", () => {
    const memory = testMemory()
    memory.writeState(LINGER_STATE_KEY, "Check the lamp first.")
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

  test("the day page and the computer live in the user moment, not the cached prefix", () => {
    const memory = testMemory()
    memory.writeDayPage({ day: "2026-12-19", page: "A quiet day; I listened to the room." })
    const working = assembleWorkingMemory({
      identity: identityCard,
      drives: initialDrives,
      moment,
      memory,
      computer: makeComputer({ apps: [] }),
      sections: [{ key: "mood", order: 1, render: () => "## Mood\nCalm." }],
    })

    const stable = renderStableContext(working)
    const volatile = renderVolatileMoment(working)

    // The mutable page and the machine's live state are gone from the prefix.
    expect(stable).not.toContain("## Today")
    expect(stable).not.toContain("A quiet day; I listened to the room.")
    expect(stable).not.toContain("## Your computer")

    // Relocated whole, in the order they had: computer, today's page, sections.
    expect(volatile).toContain("## Your computer\nThere is a computer in front of me. It is off.")
    expect(volatile).toContain("## Today\nA quiet day; I listened to the room.")
    expect(volatile.indexOf("## Your computer")).toBeLessThan(volatile.indexOf("## Today"))
    expect(volatile.indexOf("## Today")).toBeLessThan(volatile.indexOf("## Mood"))
  })

  test("a changed day page changes only the user message, never the system prefix", () => {
    const memory = testMemory()
    memory.writeEpisode({ summary: "the lamp was quiet", ts: "2026-12-19T08:00:00.000Z" })
    const morning = assemble(memory)
    memory.writeEpisode({ summary: "the lamp hummed", ts: "2026-12-19T09:00:00.000Z" })
    const afternoon = assemble(memory)

    expect(renderStableContext(afternoon)).toBe(renderStableContext(morning))
    expect(renderVolatileMoment(afternoon)).not.toBe(renderVolatileMoment(morning))
    expect(renderVolatileMoment(afternoon)).toContain("the lamp hummed")
  })

  test("the day page is the local day's, never the wall date's", () => {
    const bornAt = new Date("2026-12-19T12:00:00.000Z")
    const localBeat = BEATS_PER_DAY + 3
    const moment = atMoment({ localBeat, bornAt })
    const memory = testMemory()
    memory.writeDayPage({ day: localDayName(bornAt, localBeat), page: "The second day." })
    memory.writeDayPage({ day: moment.wall.slice(0, 10), page: "The wall's day." })

    const text = renderVolatileMoment(
      assembleWorkingMemory({ identity: identityCard, drives: initialDrives, moment, memory }),
    )

    expect(text).toContain("The second day.")
    expect(text).not.toContain("The wall's day.")
  })

  test("a clock look corrects the sense of elapsed time", () => {
    const memory = testMemory()
    memory.writeState(TIME_BELIEF_STATE_KEY, encodeTimeBelief({ anchorBeat: 4 }))
    const moment = atMoment({ localBeat: 5 })

    const corrected = assembleWorkingMemory({ identity: identityCard, drives: initialDrives, moment, memory })
    const uncorrected = assembleWorkingMemory({
      identity: identityCard,
      drives: initialDrives,
      moment,
      memory: testMemory(),
    })

    expect(uncorrected.timeLines[1]).toMatch(/A short while has passed|Not long has gone by|The last moment is close behind me/)
    expect(corrected.timeLines[1]).toMatch(/This moment follows|only just arrived|Nothing has had time to change/)
  })

  test("prompt snapshot: relocating the split leaves the assembled document unchanged", () => {
    const memory = testMemory()
    memory.writeDayPage({ day: "2026-12-19", page: "A quiet day; I listened to the room." })
    memory.openThread({ title: "watch the door", summary: "nothing came through yet" })
    memory.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })
    const working = assembleWorkingMemory({
      identity: identityCard,
      drives: initialDrives,
      moment,
      memory,
      inbox: [{ source: "operator", text: "a message arrived" }],
      recalls: memory.recall(["lamp"], 20),
      computer: makeComputer({ apps: [] }),
      sections: [{ key: "mood", order: 1, render: () => "## Mood\nCalm." }],
    })

    expect(renderWorkingMemory(working)).toMatchInlineSnapshot(`
      "I am Vigil - someone waking in the dark.

      ## My world
      a small sealed room
      - I am in a small sealed room. There is no way out of it.
      - There is a computer in front of me.

      ## Your computer
      There is a computer in front of me. It is off.

      ## Today
      A quiet day; I listened to the room.

      ## Mood
      Calm.

      ## This moment
      I wake again.
      The light in the room is bright and pale gold. The room feels wide awake.
      The last moment is close behind me.

      ## How I feel right now
      survival feels stirring; energy feels settled; curiosity feels aching; coherence feels stirring; social feels quiet.
      What pulls at me most: curiosity.

      ## What I am attending to
      Nothing yet.

      ## On my mind
      - watch the door - nothing came through yet

      ## What comes to mind
      - the lamp flickered

      ## In front of me
      - a message arrived"
    `)
  })

  test("lost time is announced once: the sentence follows the news, not the total gap", () => {
    const render = (lostDelta: number): string =>
      renderVolatileMoment(
        assembleWorkingMemory({
          identity: identityCard,
          drives: initialDrives,
          // The gap since birth is 7 beats either way; only the news changes.
          moment: atMoment({ lostDelta }),
          memory: testMemory(),
        }),
      )

    expect(render(10)).toContain("Some time passed while I was out.")
    // Already announced: the cumulative gap is still there, but it is not news.
    expect(render(0)).not.toContain("Some time passed while I was out.")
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
