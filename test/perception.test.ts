import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeInbox } from "../src/brain/inbox"
import { momentAt } from "../src/brain/moment"
import type { TickPorts } from "../src/brain/ports"
import { chatSense, perceivedText, startSenses, type PerceivedInput } from "../src/brain/senses"
import { runTick } from "../src/brain/tick"
import { makeMemory } from "../src/memory/memory"
import { makeLoopbackBus } from "../src/world/chat"
import { makeComputer } from "../src/world/computer"
import { fixedClock, fixedWorld, scriptedModel } from "./support/ports"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const moment = momentAt({ worldBeat: 12, localBeat: 5, wall: NOW })

describe("perception: from the world into a tick", () => {
  test("a chat message perceived through the sense rides into the tick's working memory", async () => {
    const context = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* makeComputer()
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, computer)], inbox)

          yield* computer.setPower(true)
          yield* computer.discover("chat")
          yield* bus.send({ from: "Nova", text: "are you awake?" })
          const input = yield* inbox.take()

          const model = scriptedModel({ calls: [{ id: "call-1", name: "rest", input: {} }] })
          const memory = makeMemory({ now: () => NOW })
          const ports: TickPorts = {
            model,
            memory,
            world: fixedWorld(moment),
            clock: fixedClock(NOW),
          }
          yield* runTick({ inbox: [perceivedText(input)] }, ports)
          return model.turns[0]?.context ?? ""
        }),
      ),
    )

    expect(context).toContain("Nova: are you awake?")
    expect(context).toContain("World beat 12, local beat 5")
  })
})
