import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import { heartbeat } from "../src/brain/heartbeat"

describe("heartbeat: the loop that never stops by itself", () => {
  test("fires immediately, then once per fixed interval, and stops when interrupted", async () => {
    const program = Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const fiber = yield* heartbeat({
        interval: "1 minute",
        tick: Ref.update(ticks, (count) => count + 1),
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
        tick: Effect.gen(function* () {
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
})
