import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { momentAt } from "../src/brain/moment"
import type { TickPorts, ToolCall } from "../src/brain/ports"
import { runTick } from "../src/brain/tick"
import { makeMemory } from "../src/memory/memory"
import { fixedClock, fixedWorld, scriptedModel } from "./support/ports"

const NOW = new Date("2026-12-19T12:00:00.000Z")

const moment = (livedTicks = 5) => momentAt({ worldBeat: 12, localBeat: livedTicks, wall: NOW })

const memory = () => makeMemory({ now: () => NOW })

const ports = (model: TickPorts["model"], mem = memory(), livedTicks = 5): TickPorts => ({
  model,
  memory: mem,
  world: fixedWorld(moment(livedTicks)),
  clock: fixedClock(NOW),
})

let nextCall = 0
const rest = (input: Record<string, unknown> = {}): ToolCall => ({ id: `rest-${++nextCall}`, name: "rest", input })
const goal = (action: string, title: string, extra: Record<string, unknown> = {}): ToolCall => ({
  id: `goals-${++nextCall}`,
  name: "goals",
  input: { action, title, ...extra },
})

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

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
      { calls: [rest()] },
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
      { calls: [rest({ journal: "I begin." })] },
    )

    const outcome = await run(runTick({}, ports(model, mem, 0)))

    expect(outcome.rest.journal).toBe("I begin.")
    expect(mem.dayPage("2026-12-19")?.episodeCount).toBe(1)
  })
})
