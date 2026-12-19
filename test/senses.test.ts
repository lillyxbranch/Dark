import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { makeInbox } from "../src/brain/inbox"
import {
  chatSense,
  orderStatusSense,
  perceivedText,
  startSenses,
  type PerceivedInput,
  type Sense,
} from "../src/brain/senses"
import { makeLoopbackBus } from "../src/world/chat"
import { makeComputer } from "../src/world/computer"
import { makeOrderStatusFeed } from "../src/world/orders"
import { makeChatApp } from "../src/computer/apps/chat"
import { makeLimits } from "../src/computer/limits"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

/** Everything one sense lets through from a fixed source. */
const perceived = (sense: Sense): Promise<readonly PerceivedInput[]> =>
  run(sense.inputs.pipe(Stream.runCollect, Effect.map((inputs) => [...inputs])))

const MESSAGE = { from: "Nova", text: "are you awake?" }

describe("senses: what reaches my inbox", () => {
  test("a chat message from another Vigil arrives as perceived input", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* makeComputer()
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, computer)], inbox)

          yield* computer.setPower(true)
          yield* computer.discover("chat")
          yield* bus.send(MESSAGE)
          return yield* inbox.take()
        }),
      ),
    )

    expect(result).toEqual({ sense: "chat", text: "Nova: are you awake?" })
    expect(perceivedText(result)).toBe("Nova: are you awake?")
  })

  test("what the chat app says reaches me as perceived input - the bus is both halves", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* makeComputer()
          const bus = yield* makeLoopbackBus()
          const chat = makeChatApp({ bus, from: "Vigil", limits: makeLimits({}) })
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, computer)], inbox)

          yield* computer.setPower(true)
          yield* computer.discover("chat")
          const send = chat.tools.find((tool) => tool.name === "chat.send")
          if (send === undefined) throw new Error("chat.send is missing")
          yield* send.handler(
            { text: "hello, other rooms" },
            { at: { beat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" } },
          )
          return yield* inbox.take()
        }),
      ),
    )

    expect(result).toEqual({ sense: "chat", text: "Vigil: hello, other rooms" })
  })

  test("the computer starts off, so chat is not heard until powered and discovered", async () => {
    const computer = await run(makeComputer())
    const messages = Stream.make(MESSAGE)

    const whileOff = await perceived(chatSense(messages, computer))
    await run(computer.setPower(true))
    const whileUndiscovered = await perceived(chatSense(messages, computer))
    await run(computer.discover("chat"))
    const whenDiscovered = await perceived(chatSense(messages, computer))

    expect(whileOff).toEqual([])
    expect(whileUndiscovered).toEqual([])
    expect(whenDiscovered).toHaveLength(1)
  })

  test("order-status changes are delivered only when notifications are enabled", async () => {
    const computer = await run(makeComputer())
    const changes = Stream.make({ orderId: "ord_1", status: "delivered" as const })

    await run(computer.setPower(true))
    await run(computer.discover("amazon"))
    const notificationsOff = await perceived(orderStatusSense(changes, computer))
    await run(computer.setNotifications(true))
    const notificationsOn = await perceived(orderStatusSense(changes, computer))

    expect(notificationsOff).toEqual([])
    expect(notificationsOn).toEqual([{ sense: "order-status", text: "order ord_1: delivered" }])
  })

  test("an order status change is not heard while the Amazon app is undiscovered", async () => {
    const computer = await run(makeComputer())
    await run(computer.setNotifications(true))
    const changes = Stream.make({ orderId: "ord_1", status: "building" as const })

    const heard = await perceived(orderStatusSense(changes, computer))

    expect(heard).toEqual([])
  })

  test("a burst of chat keeps its order in the inbox", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* makeComputer()
          const bus = yield* makeLoopbackBus()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([chatSense(bus.incoming, computer)], inbox)

          yield* computer.setPower(true)
          yield* computer.discover("chat")
          yield* bus.send({ from: "Nova", text: "one" })
          yield* bus.send({ from: "Nova", text: "two" })
          yield* bus.send({ from: "Nova", text: "three" })
          // Taking waits for the sense, so the order is the order of arrival.
          return [yield* inbox.take(), yield* inbox.take(), yield* inbox.take()]
        }),
      ),
    )

    expect(result.map(perceivedText)).toEqual(["Nova: one", "Nova: two", "Nova: three"])
  })

  test("the order feed's changes reach the inbox when notifications are on", async () => {
    const result = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const computer = yield* makeComputer()
          const orders = yield* makeOrderStatusFeed()
          const inbox = yield* makeInbox<PerceivedInput>()
          yield* startSenses([orderStatusSense(orders.changes, computer)], inbox)

          yield* computer.setPower(true)
          yield* computer.discover("amazon")
          yield* computer.setNotifications(true)
          yield* orders.publish({ orderId: "ord_9", status: "accepted", note: "queued for building" })
          return yield* inbox.take()
        }),
      ),
    )

    expect(result).toEqual({
      sense: "order-status",
      text: "order ord_9: accepted - queued for building",
    })
  })
})
