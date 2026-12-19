import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { makeLoopbackBus } from "../src/world/chat"
import { makeOrderStatusFeed } from "../src/world/orders"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

describe("the bus: the one channel between rooms", () => {
  test("a said message is heard with its sender's identity", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const bus = yield* makeLoopbackBus()
        yield* bus.send({ from: "Nova", text: "are you awake?" })
        return yield* bus.incoming.pipe(Stream.take(1), Stream.runCollect)
      }),
    )

    expect([...heard]).toEqual([{ from: "Nova", text: "are you awake?" }])
  })

  test("messages said before a listener starts are kept, in order", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const bus = yield* makeLoopbackBus()
        yield* bus.send({ from: "Nova", text: "first" })
        yield* bus.send({ from: "Mote", text: "second" })
        return yield* bus.incoming.pipe(Stream.take(2), Stream.runCollect)
      }),
    )

    expect([...heard].map((message) => message.text)).toEqual(["first", "second"])
  })

  test("the room keeps a record of what it said", async () => {
    const said = await run(
      Effect.gen(function* () {
        const bus = yield* makeLoopbackBus()
        yield* bus.send({ from: "Vigil", text: "hello" })
        return bus.said()
      }),
    )

    expect(said).toEqual([{ from: "Vigil", text: "hello" }])
  })
})

describe("order status: the Amazon app's notifications", () => {
  test("a published status change reaches a listener", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const orders = yield* makeOrderStatusFeed()
        yield* orders.publish({ orderId: "ord_1", status: "delivered", note: "left at the door" })
        return yield* orders.changes.pipe(Stream.take(1), Stream.runCollect)
      }),
    )

    expect([...heard]).toEqual([{ orderId: "ord_1", status: "delivered", note: "left at the door" }])
  })
})
