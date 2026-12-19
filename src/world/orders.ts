import { Effect, Queue, Stream } from "effect"

/** Every status an order can carry, as the builder writes them. */
export const ORDER_STATUSES = [
  "accepted",
  "rejected",
  "building",
  "delivered",
  "failed",
  "cancelled",
] as const

export type OrderStatus = (typeof ORDER_STATUSES)[number]

/** One change in one order's life, as the Amazon app learns it. */
export interface OrderStatusChange {
  readonly orderId: string
  readonly status: OrderStatus
  readonly note?: string
}

/** How many status changes may wait for the order-status sense. */
export const ORDER_FEED_CAPACITY = 64

/**
 * The Amazon app's notification source: the builder writes status files, the
 * app publishes them here, and the order-status sense decides whether Vigil
 * wants to be told. Bounded and lossless, like every input.
 */
export interface OrderStatusFeed {
  readonly changes: Stream.Stream<OrderStatusChange>
  readonly publish: (change: OrderStatusChange) => Effect.Effect<void>
}

export const makeOrderStatusFeed = (
  capacity: number = ORDER_FEED_CAPACITY,
): Effect.Effect<OrderStatusFeed> =>
  Effect.gen(function* () {
    const changes = yield* Queue.bounded<OrderStatusChange>(capacity)
    return {
      changes: Stream.fromQueue(changes),
      publish: (change) => Queue.offer(changes, change).pipe(Effect.asVoid),
    }
  })
