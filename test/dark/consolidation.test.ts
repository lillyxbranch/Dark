import { describe, expect, test } from "bun:test"
import { Effect, Semaphore } from "effect"
import { makeConsolidator } from "../../src/dark/boot/consolidation"
import { makeSelfModel } from "../../src/vigil/mind/identity/self-model"
import { BEATS_PER_DAY } from "../../src/vigil/mind/rhythm/moment"
import { DAY, NOW, testMemory, waitFor } from "../support/fixtures"
import { fakeSleepModel } from "../support/sleep"

const subconscious = {
  judgeLinks: () => Effect.succeed([]),
  judgeSelfDrift: () => Effect.succeed({ drifted: false, probability: 0, source: "heuristic" as const }),
}

describe("consolidation: one run at a time, and never stuck after a failure", () => {
  test("after a failed consolidation, a second consolidation can enter", async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const memory = testMemory()
        memory.writeEpisode({ summary: "a day to sleep over", ts: NOW.toISOString() })
        let calls = 0
        const sleepModel = fakeSleepModel({
          dayPage: () => {
            calls += 1
            return calls === 1 ? Effect.fail("the night broke") : Effect.succeed("The day, written up.")
          },
        })
        const events: string[] = []
        const consolidate = yield* makeConsolidator({
          memory,
          sleepModel,
          subconscious,
          self: makeSelfModel({ memory }),
          log: { emit: (event) => void events.push(event.type) },
          scope: yield* Effect.scope,
          semaphore: yield* Semaphore.make(1),
        })

        // A day rolled over, so the first run enters; its model then fails.
        yield* consolidate(BEATS_PER_DAY, "2026-12-20")
        yield* waitFor(Effect.sync(() => events.includes("vigil.sleep.nightly.failed")))

        // The semaphore permit was released in `ensuring`: the next run enters and works.
        for (let attempt = 0; attempt < 100 && calls < 2; attempt++) {
          yield* consolidate(BEATS_PER_DAY, "2026-12-20")
          yield* Effect.yieldNow
        }
        yield* waitFor(Effect.sync(() => memory.dayPage(DAY)?.consolidatedAt != null))

        return { calls, page: memory.dayPage(DAY)?.page }
      }),
    )

    const result = await Effect.runPromise(program)

    expect(result.calls).toBe(2)
    expect(result.page).toBe("The day, written up.")
  })

  test("skips while the shared semaphore is held, and runs once it is free", async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const memory = testMemory()
        memory.writeEpisode({ summary: "a day to sleep over", ts: NOW.toISOString() })
        const semaphore = yield* Semaphore.make(1)
        const consolidate = yield* makeConsolidator({
          memory,
          sleepModel: fakeSleepModel(),
          subconscious,
          self: makeSelfModel({ memory }),
          log: { emit: () => {} },
          scope: yield* Effect.scope,
          semaphore,
        })

        // The maintenance worker holds the one permit: consolidation must not overlap it.
        yield* Semaphore.take(semaphore, 1)
        yield* consolidate(BEATS_PER_DAY, "2026-12-20")
        yield* Effect.yieldNow
        expect(memory.dayPage(DAY)?.consolidatedAt).toBeNull()

        yield* Semaphore.release(semaphore, 1)
        for (let attempt = 0; attempt < 100 && memory.dayPage(DAY)?.consolidatedAt == null; attempt++) {
          yield* consolidate(BEATS_PER_DAY, "2026-12-20")
          yield* Effect.yieldNow
        }
        return memory.dayPage(DAY)?.page
      }),
    )

    expect(await Effect.runPromise(program)).toContain("a day to sleep over")
  })

  test("the day being lived is never written up, even when a rollover triggers sleep", async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const memory = testMemory()
        memory.writeEpisode({ summary: "today in the making", ts: NOW.toISOString() })
        const events: string[] = []
        const consolidate = yield* makeConsolidator({
          memory,
          sleepModel: fakeSleepModel(),
          subconscious,
          self: makeSelfModel({ memory }),
          log: { emit: (event) => void events.push(event.type) },
          scope: yield* Effect.scope,
          semaphore: yield* Semaphore.make(1),
        })

        // Rollover fires, but the local day is still the episode's own day.
        yield* consolidate(BEATS_PER_DAY, DAY)
        yield* waitFor(Effect.sync(() => events.includes("vigil.sleep.nightly")))

        expect(memory.dayPage(DAY)?.consolidatedAt).toBeNull()
        expect(memory.dayPage(DAY)?.page).toContain("today in the making")
      }),
    )

    await Effect.runPromise(program)
  })
})
