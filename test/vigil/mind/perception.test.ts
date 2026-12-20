import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeInbox } from "../../../src/vigil/mind/perception/inbox"
import { momentAt } from "../../../src/vigil/mind/rhythm/moment"
import type { TickPorts } from "../../../src/vigil/mind/tick/ports"
import { chatSense, startSenses, type PerceivedInput } from "../../../src/vigil/mind/perception/senses"
import { runTick } from "../../../src/vigil/mind/tick/tick"
import { availabilityOf } from "../../../src/vigil/body/computer/computer"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { makeChatHub } from "../../../src/dark/services/chat/bus"
import { fixedClock, fixedWorld, scriptedModel } from "../../support/ports"
import { NOW, atMoment, nextInput, poweredComputer, stubApp, testMemory } from "../../support/fixtures"

const moment = atMoment()

describe("perception: from the world into a tick", () => {
  test("a chat message perceived through the sense rides into the tick's working memory", async () => {
    const context = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* poweredComputer([stubApp("chat")])
          const hub = yield* makeChatHub()
          const vigil = yield* hub.join("Vigil")
          const nova = yield* hub.join("Nova")
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(vigil.incoming, availabilityOf(computer))], inbox)

          yield* nova.send("are you awake?")
          const input = yield* nextInput(inbox)
          if (input === undefined) throw new Error("nothing was perceived")

          const model = scriptedModel({ text: "I heard Nova." })
          const memory = testMemory()
          const ports: TickPorts = {
            model,
            memory,
            world: fixedWorld(moment),
            clock: fixedClock(NOW),
          }
          yield* runTick({ inbox: [{ source: input.sense, text: input.text }] }, ports)
          return `${model.turns[0]?.context ?? ""}\n${model.turns[0]?.prompt ?? ""}`
        }),
      ),
    )

    expect(context).toContain("Nova: are you awake?")
    // The moment is qualitative: light and a fuzzy stretch, never the date.
    expect(context).toContain("I wake again.")
    expect(context).toContain("The light in the room is")
    expect(context).not.toContain("2026-12-19")
  })
})
