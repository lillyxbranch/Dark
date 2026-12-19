import { describe, expect, test } from "bun:test"
import { Effect, Queue, Stream } from "effect"
import { makeInbox } from "../src/brain/inbox"
import { chatSense, startSenses, type PerceivedInput } from "../src/brain/senses"
import { makeChatApp } from "../src/computer/apps/chat"
import { makeLimits } from "../src/computer/limits"
import type { Bus, BusMessage } from "../src/world/chat"
import { makeComputer } from "../src/world/computer"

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

          const novaComputer = yield* makeComputer()
          const vigilComputer = yield* makeComputer()
          const vigilInbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(vigilBus.incoming, vigilComputer)], vigilInbox)

          yield* novaComputer.setPower(true)
          yield* novaComputer.discover("chat")
          yield* vigilComputer.setPower(true)
          yield* vigilComputer.discover("chat")

          const novaChat = makeChatApp({ bus: novaBus, from: "Nova", limits: makeLimits({}) })
          const send = novaChat.tools.find((tool) => tool.name === "chat.send")
          if (send === undefined) throw new Error("chat.send is missing")
          yield* send.handler(
            { text: "is anyone out there?" },
            { at: { beat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" } },
          )

          return yield* vigilInbox.take()
        }),
      ),
    )

    expect(heard).toEqual({ sense: "chat", text: "Nova: is anyone out there?" })
  })
})
