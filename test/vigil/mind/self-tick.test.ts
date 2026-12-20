import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { runTick } from "../../../src/vigil/mind/tick/tick"
import { makeSelfModel } from "../../../src/vigil/mind/identity/self-model"
import { testMemory, tickPorts } from "../../support/fixtures"
import { scriptedModel } from "../../support/ports"

describe("the self in a tick", () => {
  test("the conscious turn has no self CRUD tool, and wakes already knowing who it is", async () => {
    const mem = testMemory()
    const self = makeSelfModel({ memory: mem })
    self.revise("I have begun to know myself.")

    const model = scriptedModel({ text: "I sit quietly in the dark." })
    await Effect.runPromise(runTick({}, tickPorts(model, { memory: mem, self })))

    expect(model.turns[0]?.tools.specs).toEqual([])
    expect(model.turns[0]?.context).toContain("## Who I am")
    expect(model.turns[0]?.context).toContain("I have begun to know myself.")
  })
})
