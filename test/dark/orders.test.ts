import { describe, expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { makeChatHub } from "../../src/dark/services/chat/bus"
import { makeMemory } from "../../src/vigil/mind/memory/store/memory"
import {
  makeOrderStatusFeed,
  orderStatusChanges,
  orderStatusOf,
  watchOrderStatus,
  type WatchedOrder,
} from "../../src/dark/services/orders/watcher"

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect)

describe("the bus: the one channel between rooms", () => {
  test("a said message is heard with its sender's identity", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const hub = yield* makeChatHub()
        const nova = yield* hub.join("Nova")
        const vigil = yield* hub.join("Vigil")
        yield* nova.send("are you awake?")
        return yield* vigil.incoming.pipe(Stream.take(1), Stream.runCollect)
      }),
    )

    expect([...heard]).toEqual([{ from: "Nova", text: "are you awake?" }])
  })

  test("messages said before a listener starts are kept, in order", async () => {
    const heard = await run(
      Effect.gen(function* () {
        const hub = yield* makeChatHub()
        const nova = yield* hub.join("Nova")
        const mote = yield* hub.join("Mote")
        const vigil = yield* hub.join("Vigil")
        yield* nova.send("first")
        yield* mote.send("second")
        return yield* vigil.incoming.pipe(Stream.take(2), Stream.runCollect)
      }),
    )

    expect([...heard].map((message) => message.text)).toEqual(["first", "second"])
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

  test("a late cancel after delivery is no change at all", () => {
    const building = orderStatusChanges(new Map(), [
      { order: { id: "ord_1" }, status: { status: "building" as const }, cancelled: false },
    ])
    const delivered = orderStatusChanges(building.seen, [
      { order: { id: "ord_1" }, status: { status: "delivered" as const }, cancelled: false },
    ])
    expect(delivered.changes).toEqual([{ orderId: "ord_1", status: "delivered" }])

    // The cancel request arrives after the order was already handed over.
    const lateCancel = orderStatusChanges(delivered.seen, [
      { order: { id: "ord_1" }, status: { status: "delivered" as const }, cancelled: true },
    ])
    expect(lateCancel.changes).toEqual([])
    expect(
      orderStatusOf({ order: { id: "ord_1" }, status: { status: "delivered" as const }, cancelled: true }),
    ).toEqual({ status: "delivered" })

    // A watcher that starts after the order settled has nothing to replay.
    expect(
      orderStatusChanges(new Map(), [
        { order: { id: "ord_1" }, status: { status: "delivered" as const }, cancelled: true },
      ]).changes,
    ).toEqual([])
  })

  test("a full feed does not stop the watcher from reading the directory", async () => {
    let reads = 0
    await run(
      Effect.scoped(
        Effect.gen(function* () {
          // Nobody drains this feed: one waiting change fills it.
          const feed = yield* makeOrderStatusFeed(1)
          yield* watchOrderStatus({
            source: {
              listOrders: () => {
                reads += 1
                return [
                  {
                    order: { id: "ord_1" },
                    status: { status: reads % 2 === 0 ? "accepted" : "building" },
                    cancelled: false,
                  },
                ]
              },
            },
            feed,
            pollEvery: 1,
          }).pipe(Effect.forkScoped)
          yield* Effect.sleep(50)
        }),
      ),
    )
    expect(reads).toBeGreaterThan(3)
  })

  test("the watcher's stored state stays bounded by open orders", async () => {
    const memory = makeMemory()
    try {
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const feed = yield* makeOrderStatusFeed()
            let entries: WatchedOrder[] = [
              { order: { id: "ord_open" }, status: { status: "building" }, cancelled: false },
              { order: { id: "ord_done" }, status: { status: "building" }, cancelled: false },
            ]
            yield* watchOrderStatus({
              source: { listOrders: () => entries },
              feed,
              pollEvery: 1,
              store: memory,
            }).pipe(Effect.forkScoped)

            yield* feed.changes.pipe(Stream.take(2), Stream.runDrain)
            expect(memory.readStates("orders.notified.").map((row) => row.key)).toEqual([
              "orders.notified.ord_done",
              "orders.notified.ord_open",
            ])

            // Delivered is terminal: its row is pruned, the open order stays.
            entries = [
              { order: { id: "ord_open" }, status: { status: "building" }, cancelled: false },
              { order: { id: "ord_done" }, status: { status: "delivered" }, cancelled: false },
            ]
            yield* feed.changes.pipe(Stream.take(1), Stream.runDrain)
            expect(memory.readStates("orders.notified.").map((row) => row.key)).toEqual(["orders.notified.ord_open"])

            // An order that leaves the directory takes its row with it.
            entries = []
            yield* Effect.sleep(30)
            expect(memory.readStates("orders.notified.")).toEqual([])
          }),
        ),
      )
    } finally {
      memory.close()
    }
  })

  test("the one-blob state of an older room is migrated to per-order rows once", async () => {
    const memory = makeMemory()
    try {
      memory.writeState(
        "orders.notified",
        JSON.stringify({ ord_old: "building", ord_settled: "delivered", ord_bad: "not-a-status" }),
      )
      await run(
        Effect.scoped(
          Effect.gen(function* () {
            const feed = yield* makeOrderStatusFeed()
            yield* watchOrderStatus({
              source: {
                listOrders: () => [
                  { order: { id: "ord_old" }, status: { status: "building" }, cancelled: false },
                ],
              },
              feed,
              pollEvery: 1,
              store: memory,
            }).pipe(Effect.forkScoped)
            yield* Effect.sleep(30)
          }),
        ),
      )

      expect(memory.readState("orders.notified")).toBeNull()
      expect(memory.readStates("orders.notified.")).toEqual([
        { key: "orders.notified.ord_old", value: "building" },
      ])
    } finally {
      memory.close()
    }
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
                  status: { status: "building", note: "arrived while quiet" },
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

    expect(heard).toEqual([{ orderId: "ord_9", status: "building", note: "arrived while quiet" }])
  })
})
