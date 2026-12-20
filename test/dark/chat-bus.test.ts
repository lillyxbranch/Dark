import { describe, expect, test } from "bun:test"
import { Effect, Queue, Stream } from "effect"
import { makeInbox } from "../../src/vigil/mind/perception/inbox"
import { chatSense, startSenses, type PerceivedInput } from "../../src/vigil/mind/perception/senses"
import { makeChatApp } from "../../src/vigil/body/computer/apps/chat"
import { availabilityOf } from "../../src/vigil/body/computer/computer"
import { makeLimits } from "../../src/vigil/body/computer/limits"
import type { Bus, BusMessage } from "../../src/dark/services/chat/bus"
import { AT, nextInput, poweredComputer, stubApp } from "../support/fixtures"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

/**
 * A transport that is not the loopback: one shared line every connected room
 * hears. It implements exactly the Bus interface, so the chat app and the
 * chat sense cannot tell it from the in-room one.
 */
const sharedLine = () => {
  const lines = new Map<string, Queue.Queue<BusMessage>>()
  return {
    connect: (name: string): Effect.Effect<Bus> =>
      Effect.gen(function* () {
        const mine = yield* Queue.bounded<BusMessage>(64)
        lines.set(name, mine)
        return {
          incoming: Stream.fromQueue(mine),
          send: (message) =>
            Effect.forEach([...lines.values()], (line) => Queue.offer(line, message), { discard: true }),
        }
      }),
  }
}

describe("the bus is a seam, not a wire", () => {
  test("a shared transport connects two rooms without changing the sense or the actuator", async () => {
    const heard = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const line = sharedLine()
          const novaBus = yield* line.connect("Nova")
          const vigilBus = yield* line.connect("Vigil")

          const vigilComputer = yield* poweredComputer([stubApp("chat")])
          const vigilInbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(vigilBus.incoming, availabilityOf(vigilComputer))], vigilInbox)

          const novaChat = makeChatApp({ bus: novaBus, from: "Nova", limits: makeLimits({}) })
          const send = novaChat.tools.find((tool) => tool.name === "chat.send")
          if (send === undefined) throw new Error("chat.send is missing")
          yield* send.handler({ text: "is anyone out there?" }, { at: AT })

          return yield* nextInput(vigilInbox)
        }),
      ),
    )

    expect(heard).toEqual({ sense: "chat", text: "Nova: is anyone out there?" })
  })
})
