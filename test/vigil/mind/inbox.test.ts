import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Ref } from "effect"
import { makeInbox, type Inbox } from "../../../src/vigil/mind/perception/inbox"

/** Take exactly one input: wait until something is there, then poll it out. */
const take = <A>(inbox: Inbox<A>): Effect.Effect<A | undefined> =>
  Effect.gen(function* () {
    yield* inbox.awaitInput()
    const [item] = yield* inbox.drain(1)
    return item
  })

describe("inbox: what was perceived is never dropped", () => {
  test("inputs come out in the order they went in", async () => {
    const drained = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<string>()
        yield* inbox.offerAll(["first", "second", "third"])
        return yield* inbox.drain()
      }),
    )

    expect(drained).toEqual(["first", "second", "third"])
  })

  test("a full inbox suspends the newest offer instead of dropping it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<number>(2)
        yield* inbox.offerAll([1, 2])

        const offered = yield* Ref.make(false)
        const third = yield* inbox
          .offer(3)
          .pipe(Effect.andThen(Ref.set(offered, true)), Effect.forkChild)
        yield* Effect.yieldNow
        const whileFull = { size: yield* inbox.size(), offered: yield* Ref.get(offered) }

        const first = yield* take(inbox)
        yield* Effect.yieldNow
        const afterTake = { size: yield* inbox.size(), offered: yield* Ref.get(offered) }

        yield* Fiber.join(third)
        return { whileFull, first, afterTake, rest: yield* inbox.drain() }
      }),
    )

    expect(result.whileFull).toEqual({ size: 2, offered: false })
    expect(result.first).toBe(1)
    expect(result.afterTake).toEqual({ size: 2, offered: true })
    expect(result.rest).toEqual([2, 3])
  })

  test("a backlog larger than the capacity is all preserved, in order", async () => {
    const received = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<number>(2)
        const producer = yield* inbox.offerAll([1, 2, 3, 4, 5]).pipe(Effect.forkChild)

        const taken: (number | undefined)[] = []
        for (let index = 0; index < 5; index++) taken.push(yield* take(inbox))

        yield* Fiber.join(producer)
        return taken
      }),
    )

    expect(received).toEqual([1, 2, 3, 4, 5])
  })

  test("waiting for input returns at once when a backlog already waits", async () => {
    const waited = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<string>()
        yield* inbox.offer("already here")
        yield* inbox.awaitInput()
        return yield* take(inbox)
      }),
    )

    expect(waited).toBe("already here")
  })

  test("waiting for input completes when something is offered", async () => {
    const waited = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<string>()
        const waiting = yield* inbox.awaitInput().pipe(Effect.forkChild)
        yield* inbox.offer("knock")
        yield* Fiber.join(waiting)
        return yield* take(inbox)
      }),
    )

    expect(waited).toBe("knock")
  })

  test("drain is bounded by its limit and leaves the rest in order", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<number>()
        yield* inbox.offerAll([1, 2, 3, 4, 5])
        const first = yield* inbox.drain(2)
        return { first, rest: yield* inbox.drain(10) }
      }),
    )

    expect(result.first).toEqual([1, 2])
    expect(result.rest).toEqual([3, 4, 5])
  })

  test("an input offered to wait is kept but does not wake a waiting heartbeat", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<string>()
        const woke = yield* Ref.make(false)
        const waiting = yield* inbox
          .awaitInput()
          .pipe(Effect.andThen(Ref.set(woke, true)), Effect.forkChild)
        yield* Effect.yieldNow

        yield* inbox.offer("quiet", { wake: false })
        yield* Effect.yieldNow
        const afterQuiet = yield* Ref.get(woke)

        yield* inbox.offer("loud")
        yield* Fiber.join(waiting)
        return { afterQuiet, afterLoud: yield* Ref.get(woke), kept: yield* inbox.drain() }
      }),
    )

    expect(result.afterQuiet).toBe(false)
    expect(result.afterLoud).toBe(true)
    expect(result.kept).toEqual(["quiet", "loud"])
  })

  test("a quiet backlog does not wake the heartbeat, a salient one still does", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const inbox = yield* makeInbox<string>()
        for (const quiet of ["a", "b", "c"]) yield* inbox.offer(quiet, { wake: false })
        const woke = yield* Ref.make(false)
        // The backlog itself is not a wake-up: draining it is the next beat's job.
        const waiting = yield* inbox
          .awaitInput()
          .pipe(Effect.andThen(Ref.set(woke, true)), Effect.forkChild)
        yield* Effect.yieldNow
        const beforeSalient = yield* Ref.get(woke)

        yield* inbox.offer("d")
        yield* Fiber.join(waiting)
        return { beforeSalient, afterSalient: yield* Ref.get(woke) }
      }),
    )

    expect(result.beforeSalient).toBe(false)
    expect(result.afterSalient).toBe(true)
  })
})
