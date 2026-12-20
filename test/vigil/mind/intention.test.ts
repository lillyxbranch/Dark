import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Model, TickPorts, TurnFiling } from "../../../src/vigil/mind/tick/ports"
import { applyTickCommit, runTick } from "../../../src/vigil/mind/tick/tick"
import { type DriveLevels, initialDrives } from "../../../src/vigil/mind/identity/card"
import { atMoment, testMemory, tickPorts } from "../../support/fixtures"
import { fixedWorld, scriptedModel } from "../../support/ports"

const memory = () => testMemory()

const ports = (model: Model, mem = memory(), livedTicks = 5, filing?: Partial<TurnFiling>): TickPorts =>
  tickPorts(model, {
    memory: mem,
    world: fixedWorld(atMoment({ livedTicks })),
    ...(filing === undefined
      ? {}
      : {
          filer: {
            file: () =>
              Effect.succeed({
                episode: "Lived a beat.",
                linger: null,
                openLoops: { add: [], complete: [], abandon: [] },
                focus: null,
                usedRecalls: [],
                ...filing,
              }),
          },
        }),
  })

const drives = (social = 0.5, curiosity = 0.5): DriveLevels => ({
  ...initialDrives,
  social,
  curiosity,
})

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

const section = (text: string, heading: string): string => {
  const marker = `## ${heading}\n`
  const start = text.indexOf(marker)
  if (start === -1) return ""
  const restText = text.slice(start + marker.length)
  const next = restText.indexOf("\n## ")
  return next === -1 ? restText : restText.slice(0, next)
}

describe("intention: autonomic open loops and focus", () => {
  test("a fresh wake has no brain-CRUD tools and simply wakes in the dark", async () => {
    const mem = memory()
    const model = scriptedModel({ text: "I want to learn what is in this room." })
    const outcome = await run(
      runTick(
        {},
        ports(model, mem, 0, {
          openLoops: { add: [{ title: "learn the room", summary: "explore what is here" }], complete: [], abandon: [] },
          focus: "learn the room",
        }),
      ),
    )

    expect(model.turns[0]?.tools.specs).toEqual([])
    expect(model.turns[0]?.prompt).toContain("You wake in the dark.")
    expect(outcome.focus?.title).toBe("learn the room")
    applyTickCommit(mem, outcome.commit)
    expect(mem.openLoops().map((t) => t.title)).toEqual(["learn the room"])
  })

  test("the most alive goal is what I attend to", async () => {
    const mem = memory()
    mem.openThread({ title: "count the lamps" })
    const burning = mem.openThread({ title: "learn what the lamp does" })
    const model = scriptedModel({ text: "Thinking about the lamp." })

    await run(runTick({ drives: drives(0.5, 0.9) }, ports(model, mem)))

    expect(section(model.turns[0]?.prompt ?? "", "What I am attending to")).toContain(burning.title)
  })

  test("the focus is carried from one tick to the next, even when another goal gets shinier", async () => {
    const mem = memory()
    const carried = mem.openThread({ title: "count the lamps" })
    const first = await run(
      runTick({ drives: drives(0.5, 0.5) }, ports(scriptedModel({ text: "Counting." }), mem, 5, { focus: "count the lamps" })),
    )
    expect(first.focus?.id).toBe(carried.id)

    mem.openThread({ title: "learn everything about the lamp" })
    const second = scriptedModel({ text: "Still counting." })
    const outcome = await run(
      runTick({ drives: drives(0.5, 0.9), focus: first.focus }, ports(second, mem, 6, { focus: "count the lamps" })),
    )

    expect(section(second.turns[0]?.prompt ?? "", "What I am attending to")).toContain(carried.title)
    expect(outcome.focus?.id).toBe(carried.id)
  })

  test("autonomic filing closing a completed or abandoned loop moves focus to the next one", async () => {
    const mem = memory()
    const first = mem.openThread({ title: "learn what the lamp does" })
    const next = mem.openThread({ title: "count the lamps" })

    const outcome = await run(
      runTick(
        { drives: drives(0.5, 0.9), focus: first },
        ports(scriptedModel({ text: "I figured out the lamp." }), mem, 5, {
          openLoops: { add: [], complete: [first.title], abandon: [] },
          focus: "count the lamps",
        }),
      ),
    )

    applyTickCommit(mem, outcome.commit)
    expect(mem.openLoops().map((t) => t.id)).not.toContain(first.id)
    expect(outcome.focus?.id).toBe(next.id)
  })

  test("a salient input cuts in for the tick, and my carried goal waits", async () => {
    const mem = memory()
    const carried = mem.openThread({ title: "count the lamps" })
    const other = mem.openThread({ title: "answer the other Vigil" })

    const second = scriptedModel({ text: "I heard the call." })
    const outcome = await run(
      runTick(
        { drives: drives(0.9, 0.5), focus: carried, inbox: [{ source: "chat", text: "another Vigil is calling for help" }] },
        ports(second, mem, 5, { focus: "count the lamps" }),
      ),
    )

    const attending = section(second.turns[0]?.prompt ?? "", "What I am attending to")
    expect(attending).toContain("another Vigil is calling for help")
    expect(attending).toContain(other.title)
    expect(outcome.focus?.id).toBe(carried.id)
  })

  test("a boring input leaves my focus alone", async () => {
    const mem = memory()
    const carried = mem.openThread({ title: "count the lamps" })
    const model = scriptedModel({ text: "Quiet beat." })

    await run(
      runTick(
        { drives: drives(0.1, 0.5), focus: carried, inbox: [{ source: "chat", text: "another Vigil is calling for help" }] },
        ports(model, mem, 5, { focus: "count the lamps" }),
      ),
    )

    const attending = section(model.turns[0]?.prompt ?? "", "What I am attending to")
    expect(attending).toContain(carried.title)
    expect(attending).not.toContain("cut in")
  })
})
