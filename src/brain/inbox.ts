import { Deferred, Effect, Option, Queue, Ref } from "effect"

/** How many perceived inputs may wait for the next tick. */
export const INBOX_CAPACITY = 256

/** Whether offering an input should rouse a heartbeat waiting on the inbox. */
export interface OfferOptions {
  /**
   * `true` (the default) wakes a waiting heartbeat; `false` queues the input
   * quietly, so it waits for the next beat instead of interrupting one.
   */
  readonly wake?: boolean
}

/**
 * The bounded queue of perceived inputs, drained by the next tick.
 *
 * It is a mail slot, not a funnel: when full, an offer waits for room instead
 * of dropping or overwriting - nothing that was perceived is ever lost. Order
 * is the order of arrival, always.
 *
 * Waiting is level-triggered on *salient* inputs only: a quiet input is queued
 * but does not wake the heartbeat; the next beat drains everything waiting.
 */
export interface Inbox<A> {
  /** Put one input in the inbox, waiting for room if it is full. */
  readonly offer: (item: A, options?: OfferOptions) => Effect.Effect<void>
  /** Put many inputs in, in order, waiting for room as needed; all of them wake. */
  readonly offerAll: (items: Iterable<A>) => Effect.Effect<void>
  /**
   * Complete when at least one salient input is waiting. Never consumes
   * anything, so racing it against a sleep cannot lose an input.
   */
  readonly awaitInput: () => Effect.Effect<void>
  /** Take up to `limit` waiting inputs, in order, without waiting for more (all by default). */
  readonly drain: (limit?: number) => Effect.Effect<readonly A[]>
  /** Take one input, waiting for it if the inbox is empty. */
  readonly take: () => Effect.Effect<A>
  readonly size: () => Effect.Effect<number>
}

interface Entry<A> {
  readonly item: A
  readonly wake: boolean
}

export const makeInbox = <A>(capacity: number = INBOX_CAPACITY): Effect.Effect<Inbox<A>> =>
  Effect.gen(function* () {
    const queue = yield* Queue.bounded<Entry<A>>(capacity)
    // The one waiter a heartbeat registers; a salient offer completes it and clears it.
    const waiter = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined)
    // How many queued inputs are salient. Counted rather than derived from the
    // queue's size so a quiet input can never wake a heartbeat by arriving in
    // the window between a waiter's size check and its registration.
    const salient = yield* Ref.make(0)

    /** An entry leaving the queue stops counting as salient. */
    const consume = (entry: Entry<A>): Effect.Effect<void> =>
      entry.wake ? Ref.update(salient, (count) => Math.max(0, count - 1)) : Effect.void

    const offer = (item: A, options?: OfferOptions) =>
      Effect.gen(function* () {
        const wake = options?.wake ?? true
        yield* Queue.offer(queue, { item, wake })
        if (!wake) return
        yield* Ref.update(salient, (count) => count + 1)
        const waiting = yield* Ref.getAndSet(waiter, undefined)
        if (waiting !== undefined) yield* Deferred.succeed(waiting, undefined)
      })

    const awaitInput = () =>
      Effect.gen(function* () {
        if ((yield* Ref.get(salient)) > 0) return
        const waiting = yield* Deferred.make<void>()
        yield* Ref.set(waiter, waiting)
        // A salient offer may have landed between the check and the
        // registration; it would not have seen this waiter, so check again.
        if ((yield* Ref.get(salient)) > 0) yield* Deferred.succeed(waiting, undefined)
        yield* Deferred.await(waiting)
      })

    const take = () =>
      Effect.gen(function* () {
        const entry = yield* Queue.take(queue)
        yield* consume(entry)
        return entry.item
      })

    const drain = (limit = Number.POSITIVE_INFINITY) =>
      Effect.gen(function* () {
        // `takeBetween(0, n)` short-circuits to nothing in Effect v4, so a
        // bounded batch is a non-blocking poll loop instead.
        const taken: A[] = []
        while (taken.length < limit) {
          const entry = yield* Queue.poll(queue)
          if (Option.isNone(entry)) break
          yield* consume(entry.value)
          taken.push(entry.value.item)
        }
        return taken
      })

    return {
      offer,
      offerAll: (items) => Effect.forEach(items, (item) => offer(item), { discard: true }),
      awaitInput,
      drain,
      take,
      size: () => Queue.size(queue),
    }
  })
