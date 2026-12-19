import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import { heartbeat } from "../src/brain/heartbeat"
import { makeInbox } from "../src/brain/inbox"

/** Run `condition` between yields until it holds; the fibers need turns to progress. */
const waitFor = (condition: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt++) {
      if (yield* condition) return
      yield* Effect.yieldNow
    }
    throw new Error("condition never became true")
  })

describe("heartbeat: the loop that never stops by itself", () => {
  test("fires immediately, then once per fixed interval, and stops when interrupted", async () => {
    const program = Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const fiber = yield* heartbeat({
        interval: "1 minute",
        tick: () => Ref.update(ticks, (count) => count + 1),
      }).pipe(Effect.forkChild)

      yield* TestClock.adjust("2 minutes")
      const before = yield* Ref.get(ticks)
      yield* Fiber.interrupt(fiber)
      yield* TestClock.adjust("5 minutes")
      return { before, after: yield* Ref.get(ticks) }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.before).toBe(3) // t=0, t=1m, t=2m
    expect(result.after).toBe(3) // interrupted: time passing runs nothing
  })

  test("a failed tick never kills the loop", async () => {
    const program = Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const failures = yield* Ref.make(0)
      const fiber = yield* heartbeat({
        interval: "1 minute",
        tick: () =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(ticks, (made) => made + 1)
            if (count === 2) return yield* Effect.fail("the second tick broke")
          }),
        onError: () => Ref.update(failures, (count) => count + 1),
      }).pipe(Effect.forkChild)

      yield* TestClock.adjust("2 minutes")
      const result = { ticks: yield* Ref.get(ticks), failures: yield* Ref.get(failures) }
      yield* Fiber.interrupt(fiber)
      return result
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result).toEqual({ ticks: 3, failures: 1 })
  })

  test("input wakes the loop before the interval elapses", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offer("knock")
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.length === 2))
      const beforeHour = yield* Ref.get(ticks)

      yield* TestClock.adjust("1 hour")
      const afterHour = yield* Ref.get(ticks)
      yield* Fiber.interrupt(fiber)
      return { beforeHour, afterHour }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.beforeHour).toEqual([[], ["knock"]])
    expect(result.afterHour).toEqual([[], ["knock"], []])
  })

  test("a quiet input waits for the beat; a salient one wakes the loop", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offer("quiet", { wake: false })
      yield* Effect.yieldNow
      const whileQuiet = yield* Ref.get(ticks)

      yield* inbox.offer("loud")
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.length === 2))
      const afterSalient = yield* Ref.get(ticks)

      yield* Fiber.interrupt(fiber)
      return { whileQuiet, afterSalient }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.whileQuiet).toEqual([[]])
    expect(result.afterSalient).toEqual([[], ["quiet", "loud"]])
  })

  test("a backlog is drained in order across ticks, nothing lost between them", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offerAll(["a", "b", "c", "d", "e"])
      yield* waitFor(
        Effect.map(Ref.get(ticks), (all) => all.slice(1).flat().length === 5),
      )
      const batches = yield* Ref.get(ticks)

      yield* Fiber.interrupt(fiber)
      return batches
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result[0]).toEqual([])
    expect(result.slice(1).flat()).toEqual(["a", "b", "c", "d", "e"])
  })

  test("a batch is capped per tick and the remainder waits in order", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<number>()
      const ticks = yield* Ref.make<readonly (readonly number[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        maxInputsPerTick: 2,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offerAll([1, 2, 3, 4, 5])
      yield* waitFor(
        Effect.map(Ref.get(ticks), (all) => all.slice(1).flat().length === 5),
      )
      const batches = yield* Ref.get(ticks)

      yield* Fiber.interrupt(fiber)
      return batches
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.slice(1).flat()).toEqual([1, 2, 3, 4, 5])
    expect(result.slice(1).every((batch) => batch.length <= 2)).toBe(true)
  })
})
