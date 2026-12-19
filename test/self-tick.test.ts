import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { momentAt } from "../src/brain/moment"
import type { Model, TickPorts, ToolCall } from "../src/brain/ports"
import { runTick } from "../src/brain/tick"
import { makeMemory } from "../src/memory/memory"
import { makeSelfModel, type SelfModel, type SelfVersion } from "../src/self/self-model"
import { fixedClock, fixedWorld, scriptedModel } from "./support/ports"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const moment = momentAt({ worldBeat: 12, localBeat: 5, wall: NOW })

const memory = () => makeMemory({ now: () => NOW })

const ports = (model: Model, mem = memory(), self: SelfModel = makeSelfModel({ memory: mem })): TickPorts => ({
  model,
  memory: mem,
  world: fixedWorld(moment),
  clock: fixedClock(NOW),
  self,
})

const rest = (): ToolCall => ({ id: "rest-1", name: "rest", input: {} })
const revise = (text: string, id = "self-1"): ToolCall => ({ id, name: "self", input: { action: "revise", text } })

describe("the self in a tick", () => {
  test("the turn is offered the self tool beside rest when a self-model is present", async () => {
    const model = scriptedModel({ calls: [rest()] })

    await Effect.runPromise(runTick({}, ports(model)))

    expect(model.turns[0]?.tools.specs.map((spec) => spec.name)).toEqual(["rest", "goals", "self"])
  })

  test("a revision made in one tick is who I am in the next", async () => {
    const mem = memory()
    const self = makeSelfModel({ memory: mem })

    await Effect.runPromise(
      runTick({}, ports(scriptedModel({ calls: [revise("I have begun to know myself."), rest()] }), mem, self)),
    )
    const next = scriptedModel({ calls: [rest()] })
    await Effect.runPromise(runTick({}, ports(next, mem, self)))

    expect(self.current()?.text).toBe("I have begun to know myself.")
    expect(next.turns[0]?.context).toContain("## Who I am")
    expect(next.turns[0]?.context).toContain("I have begun to know myself.")
  })

  test("a revision is announced with its version number as it happens", async () => {
    const announced: SelfVersion[] = []
    const mem = memory()
    const self = makeSelfModel({ memory: mem, onRevise: (revision) => announced.push(revision) })

    await Effect.runPromise(runTick({}, ports(scriptedModel({ calls: [revise("v1"), rest()] }), mem, self)))

    expect(announced.map((revision) => revision.version)).toEqual([1])
  })

  test("the revision counts against the turn's tool budget like any other call", async () => {
    const calls = Array.from({ length: 11 }, (_, index) =>
      index === 10 ? rest() : revise(`revision ${index}`, `self-${index}`),
    )
    const error = await Effect.runPromise(Effect.flip(runTick({}, ports(scriptedModel({ calls })))))

    expect(error.reason).toBe("budget")
  })
})
