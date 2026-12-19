import { Deferred, Effect, Option, Queue, Ref } from "effect"

/** How many perceived inputs may wait for the next tick. */
export const INBOX_CAPACITY = 256

/**
 * The bounded queue of perceived inputs, drained by the next tick.
 *
 * It is a mail slot, not a funnel: when full, an offer waits for room instead
 * of dropping or overwriting - nothing that was perceived is ever lost. Order
 * is the order of arrival, always.
 */
export interface Inbox<A> {
  /** Put one input in the inbox, waiting for room if it is full. */
  readonly offer: (item: A) => Effect.Effect<void>
  /** Put many inputs in, in order, waiting for room as needed. */
  readonly offerAll: (items: Iterable<A>) => Effect.Effect<void>
  /**
   * Complete when at least one input is waiting. Never consumes anything, so
   * racing it against a sleep cannot lose an input.
   */
  readonly awaitInput: () => Effect.Effect<void>
  /** Take up to `limit` waiting inputs, in order, without waiting for more (all by default). */
  readonly drain: (limit?: number) => Effect.Effect<readonly A[]>
  /** Take one input, waiting for it if the inbox is empty. */
  readonly take: () => Effect.Effect<A>
  readonly size: () => Effect.Effect<number>
}

export const makeInbox = <A>(capacity: number = INBOX_CAPACITY): Effect.Effect<Inbox<A>> =>
  Effect.gen(function* () {
    const queue = yield* Queue.bounded<A>(capacity)
    // The one waiter a heartbeat registers; an offer completes it and clears it.
    const waiter = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined)

    const offer = (item: A) =>
      Effect.gen(function* () {
        yield* Queue.offer(queue, item)
        const waiting = yield* Ref.getAndSet(waiter, undefined)
        if (waiting !== undefined) yield* Deferred.succeed(waiting, undefined)
      })

    const awaitInput = () =>
      Effect.gen(function* () {
        if ((yield* Queue.size(queue)) > 0) return
        const waiting = yield* Deferred.make<void>()
        yield* Ref.set(waiter, waiting)
        // An offer may have landed between the size check and the registration;
        // it would not have seen this waiter, so check again now that it exists.
        if ((yield* Queue.size(queue)) > 0) yield* Deferred.succeed(waiting, undefined)
        yield* Deferred.await(waiting)
      })

    return {
      offer,
      offerAll: (items) => Effect.forEach(items, offer, { discard: true }),
      awaitInput,
      drain: (limit = Number.POSITIVE_INFINITY) =>
        Effect.gen(function* () {
          // `takeBetween(0, n)` short-circuits to nothing in Effect v4, so a
          // bounded batch is a non-blocking poll loop instead.
          const taken: A[] = []
          while (taken.length < limit) {
            const item = yield* Queue.poll(queue)
            if (Option.isNone(item)) break
            taken.push(item.value)
          }
          return taken
        }),
      take: () => Queue.take(queue),
      size: () => Queue.size(queue),
    }
  })
