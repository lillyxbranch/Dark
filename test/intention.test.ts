import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { momentAt } from "../src/brain/moment"
import type { TickPorts, ToolCall } from "../src/brain/ports"
import { runTick } from "../src/brain/tick"
import { makeMemory } from "../src/memory/memory"
import { fixedClock, fixedWorld, scriptedModel } from "./support/ports"
import { NOW, atMoment, rest, testMemory, tickPorts } from "./support/fixtures"

const moment = (livedTicks = 5) => atMoment({ localBeat: livedTicks })

const memory = () => testMemory()

const ports = (model: TickPorts["model"], mem = memory(), livedTicks = 5): TickPorts =>
  tickPorts(model, { memory: mem, world: fixedWorld(moment(livedTicks)) })

let nextCall = 0
const goal = (action: string, title: string, extra: Record<string, unknown> = {}): ToolCall => ({
  id: `goals-${++nextCall}`,
  name: "goals",
  input: { action, title, ...extra },
})

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

/** The part of the waking text under one markdown heading. */
const section = (context: string, heading: string): string => {
  const start = context.indexOf(`## ${heading}`)
  if (start < 0) return ""
  const end = context.indexOf("\n## ", start + 1)
  return context.slice(start, end < 0 ? undefined : end)
}

const drives = (social: number, curiosity = 0.5) => ({
  survival: 0.5,
  energy: 0.5,
  curiosity,
  coherence: 0.5,
  social,
})

describe("intention: my first tick writes my goals", () => {
  test("every turn offers the goals tool beside rest", async () => {
    const model = scriptedModel({ calls: [rest()] })

    await run(runTick({}, ports(model)))

    expect(model.turns[0]?.tools.specs.map((spec) => spec.name)).toContain("goals")
  })

  test("my first tick is for writing the goals I will live by", async () => {
    const mem = memory()
    const model = scriptedModel(
      { calls: [goal("add", "learn the room"), goal("add", "make a friend")] },
      { calls: [rest({ focus: "learn the room" })] },
    )

    await run(runTick({}, ports(model, mem, 0)))

    expect(mem.openLoops().map((thread) => thread.title).sort()).toEqual(["learn the room", "make a friend"])
    expect(model.turns[0]?.prompt).toContain("first time")
    expect(model.turns[0]?.prompt).toContain("write the goals")
  })

  test("a later tick wakes without the first-tick charge", async () => {
    const model = scriptedModel({ calls: [rest()] })

    await run(runTick({}, ports(model, memory(), 1)))

    expect(model.turns[0]?.prompt).not.toContain("first time")
  })

  test("I cannot rest on my first tick before writing a goal", async () => {
    const mem = memory()
    const model = scriptedModel(
      { calls: [rest({ journal: "nothing yet" })] },
      { calls: [goal("add", "learn the room")] },
      { calls: [rest({ journal: "I begin.", focus: "learn the room" })] },
    )

    const outcome = await run(runTick({}, ports(model, mem, 0)))

    expect(outcome.rest.journal).toBe("I begin.")
    expect(mem.dayPage("2026-12-19")?.episodeCount).toBe(1)
  })
})

describe("intention: the focus", () => {
  test("the most alive goal is what I attend to", async () => {
    const mem = memory()
    mem.openThread({ title: "count the lamps" })
    const burning = mem.openThread({ title: "learn what the lamp does" })
    const model = scriptedModel({ calls: [rest()] })

    await run(runTick({ drives: drives(0.5, 0.9) }, ports(model, mem)))

    expect(section(model.turns[0]?.context ?? "", "What I am attending to")).toContain(burning.title)
  })

  test("the focus is carried from one tick to the next, even when another goal gets shinier", async () => {
    const mem = memory()
    const carried = mem.openThread({ title: "count the lamps" })
    const first = await run(
      runTick({ drives: drives(0.5, 0.5) }, ports(scriptedModel({ calls: [rest({ focus: "count the lamps" })] }), mem)),
    )

    expect(first.focus?.id).toBe(carried.id)

    // A new, far more alluring goal appears - but intention persists.
    mem.openThread({ title: "learn everything about the lamp" })
    const second = scriptedModel({ calls: [rest({ focus: "count the lamps" })] })
    const outcome = await run(
      runTick({ drives: drives(0.5, 0.9), focus: first.focus }, ports(second, mem)),
    )

    expect(section(second.turns[0]?.context ?? "", "What I am attending to")).toContain(carried.title)
    expect(outcome.focus?.id).toBe(carried.id)
  })

  test("completing the goal I attend to moves the focus to the next one", async () => {
    const mem = memory()
    const first = mem.openThread({ title: "learn what the lamp does" })
    const next = mem.openThread({ title: "count the lamps" })
    const carried = await run(
      runTick(
        { drives: drives(0.5, 0.9) },
        ports(scriptedModel({ calls: [rest({ focus: "learn what the lamp does" })] }), mem),
      ),
    )
    expect(carried.focus?.id).toBe(first.id)

    const outcome = await run(
      runTick(
        { drives: drives(0.5, 0.9), focus: carried.focus },
        ports(scriptedModel({ calls: [goal("complete", first.title), rest({ focus: "count the lamps" })] }), mem),
      ),
    )

    expect(mem.openLoops().map((thread) => thread.id)).not.toContain(first.id)
    expect(outcome.focus?.id).toBe(next.id)
  })

  test("abandoning the goal I attend to moves the focus too", async () => {
    const mem = memory()
    const first = mem.openThread({ title: "learn what the lamp does" })
    const next = mem.openThread({ title: "count the lamps" })
    const carried = await run(
      runTick(
        { drives: drives(0.5, 0.9) },
        ports(scriptedModel({ calls: [rest({ focus: "learn what the lamp does" })] }), mem),
      ),
    )

    const outcome = await run(
      runTick(
        { drives: drives(0.5, 0.9), focus: carried.focus },
        ports(scriptedModel({ calls: [goal("abandon", first.title), rest({ focus: "count the lamps" })] }), mem),
      ),
    )

    expect(outcome.focus?.id).toBe(next.id)
  })

  test("a salient input cuts in for the tick, and my carried goal waits", async () => {
    const mem = memory()
    const carried = mem.openThread({ title: "count the lamps" })
    const other = mem.openThread({ title: "answer the other Vigil" })
    const first = await run(
      runTick(
        { drives: drives(0.5, 0.5) },
        ports(scriptedModel({ calls: [rest({ focus: "answer the other Vigil" })] }), mem),
      ),
    )
    expect(first.focus?.id).toBe(other.id)

    // Carry the lamp goal, then let a cry for help land.
    const second = scriptedModel({ calls: [rest({ focus: "count the lamps" })] })
    const outcome = await run(
      runTick(
        { drives: drives(0.9, 0.5), focus: carried, inbox: [{ source: "chat", text: "another Vigil is calling for help" }] },
        ports(second, mem),
      ),
    )

    const attending = section(second.turns[0]?.context ?? "", "What I am attending to")
    expect(attending).toContain("another Vigil is calling for help")
    expect(attending).toContain(other.title)
    expect(outcome.focus?.id).toBe(carried.id)
  })

  test("a boring input leaves my focus alone", async () => {
    const mem = memory()
    const carried = mem.openThread({ title: "count the lamps" })
    const model = scriptedModel({ calls: [rest({ focus: "count the lamps" })] })

    await run(
      runTick(
        { drives: drives(0.1, 0.5), focus: carried, inbox: [{ source: "chat", text: "another Vigil is calling for help" }] },
        ports(model, mem),
      ),
    )

    const attending = section(model.turns[0]?.context ?? "", "What I am attending to")
    expect(attending).toContain(carried.title)
    expect(attending).not.toContain("cut in")
  })

  test("the focus rest names is what I carry next", async () => {
    const mem = memory()
    const outcome = await run(
      runTick({ drives: drives(0.5) }, ports(scriptedModel({ calls: [rest({ focus: "the lamp" })] }), mem)),
    )

    expect(outcome.focus?.title).toBe("the lamp")
    expect(mem.openLoops().map((thread) => thread.title)).toContain("the lamp")
  })
})
