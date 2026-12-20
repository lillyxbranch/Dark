import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { FILER_TIMEOUT_MS, heuristicFiling, makeTurnFiler } from "../../../src/vigil/mind/tick/filing"
import type { TurnFilerInput } from "../../../src/vigil/mind/tick/ports"

const input: TurnFilerInput = {
  thought: "The lamp would not turn on, so I left it be.",
  actions: [{ name: "lamp.switch", result: "the switch clicked" }],
  inbox: ["a knock at the door"],
  openLoops: [{ id: "loop-1", title: "fix the lamp", summary: "the bulb may be loose" }],
  currentFocus: "loop-1",
}

describe("filing: the autonomic pass never blocks the beat", () => {
  test("a filer that never answers times out and falls back to heuristic filing", async () => {
    const filer = makeTurnFiler(() => Effect.never)

    const program = Effect.gen(function* () {
      const fiber = yield* filer.file(input).pipe(Effect.forkChild)
      yield* TestClock.adjust(FILER_TIMEOUT_MS)
      const filed = yield* Fiber.join(fiber)
      const at = yield* TestClock.testClockWith((clock) =>
        Effect.sync(() => clock.currentTimeMillisUnsafe()),
      )
      return { filed, at }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(result.filed).toEqual(heuristicFiling(input))
    expect(result.at).toBe(FILER_TIMEOUT_MS)
  })
})
