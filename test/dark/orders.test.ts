import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { makeLoopbackBus } from "../../src/dark/services/chat/bus"
import { makeOrderStatusFeed, orderStatusChanges, watchOrderStatus } from "../../src/dark/services/orders/watcher"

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

  test("only real moves are changes: the first poll announces what exists", () => {
    const entries = [{ order: { id: "ord_1" }, status: { status: "accepted" as const }, cancelled: false }]

    const first = orderStatusChanges(new Map(), entries)
    expect(first.changes).toEqual([{ orderId: "ord_1", status: "accepted" }])

    const quiet = orderStatusChanges(first.seen, entries)
    expect(quiet.changes).toEqual([])

    const delivered = orderStatusChanges(quiet.seen, [
      { order: { id: "ord_1" }, status: { status: "delivered" as const, note: "at the door" }, cancelled: false },
    ])
    expect(delivered.changes).toEqual([{ orderId: "ord_1", status: "delivered", note: "at the door" }])
  })

  test("a cancel is one change, and an order with no answer yet says nothing", () => {
    const first = orderStatusChanges(new Map(), [
      { order: { id: "ord_1" }, status: null, cancelled: false },
      { order: { id: "ord_2" }, status: { status: "building" as const }, cancelled: false },
    ])
    expect(first.changes).toEqual([{ orderId: "ord_2", status: "building" }])

    const cancelled = orderStatusChanges(first.seen, [
      { order: { id: "ord_2" }, status: { status: "building" as const }, cancelled: true },
    ])
    expect(cancelled.changes).toEqual([{ orderId: "ord_2", status: "cancelled" }])

    // The same world read again is not a second notification.
    expect(
      orderStatusChanges(cancelled.seen, [
        { order: { id: "ord_2" }, status: { status: "building" as const }, cancelled: true },
      ]).changes,
    ).toEqual([])
  })

  test("the watcher publishes every change it sees in the order files", async () => {
    const heard = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const feed = yield* makeOrderStatusFeed()
          let current: { status: "accepted" | "delivered"; note?: string } = { status: "accepted" }
          yield* watchOrderStatus({
            source: { listOrders: () => [{ order: { id: "ord_7" }, status: current, cancelled: false }] },
            feed,
            pollEvery: 1,
          }).pipe(Effect.forkScoped)

          const first = yield* feed.changes.pipe(Stream.take(1), Stream.runCollect)
          current = { status: "delivered", note: "left with the doorman" }
          const second = yield* feed.changes.pipe(Stream.take(1), Stream.runCollect)
          return [[...first], [...second]]
        }),
      ),
    )

    expect(heard).toEqual([
      [{ orderId: "ord_7", status: "accepted" }],
      [{ orderId: "ord_7", status: "delivered", note: "left with the doorman" }],
    ])
  })

  test("unseen status updates wait while canDeliver is false and replay once enabled", async () => {
    let enabled = false
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const feed = yield* makeOrderStatusFeed()
          yield* watchOrderStatus({
            source: {
              listOrders: () => [
                {
                  order: { id: "ord_9" },
                  status: { status: "delivered", note: "arrived while quiet" },
                  cancelled: false,
                },
              ],
            },
            feed,
            pollEvery: 10,
            canDeliver: () => Effect.sync(() => enabled),
          }).pipe(Effect.forkScoped)

          // Poll once while disabled: nothing delivered, nothing lost.
          yield* Effect.sleep(25)
          enabled = true
          const first = yield* feed.changes.pipe(Stream.take(1), Stream.runCollect)
          return [...first]
        }),
      ),
    )

    expect(heard).toEqual([{ orderId: "ord_9", status: "delivered", note: "arrived while quiet" }])
  })
})
