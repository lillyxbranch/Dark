import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeConsolidator } from "../../src/dark/boot/consolidation"
import { makeSelfModel } from "../../src/vigil/mind/identity/self-model"
import { BEATS_PER_DAY } from "../../src/vigil/mind/rhythm/moment"
import { DAY, NOW, testMemory, waitFor } from "../support/fixtures"
import { fakeSleepModel } from "../support/sleep"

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
          subconscious: {
            judgeLinks: () => Effect.succeed([]),
            judgeSelfDrift: () => Effect.succeed({ drifted: false, probability: 0, source: "heuristic" }),
          },
          self: makeSelfModel({ memory }),
          log: { emit: (event) => void events.push(event.type) },
          scope: yield* Effect.scope,
        })

        // A day rolled over, so the first run enters; its model then fails.
        yield* consolidate(BEATS_PER_DAY)
        yield* waitFor(Effect.sync(() => events.includes("vigil.sleep.nightly.failed")))

        // The busy flag was released in `ensuring`: the next run enters and works.
        for (let attempt = 0; attempt < 100 && calls < 2; attempt++) {
          yield* consolidate(BEATS_PER_DAY)
          yield* Effect.yieldNow
        }
        yield* waitFor(Effect.sync(() => memory.dayPage(DAY) !== null))

        return { calls, page: memory.dayPage(DAY)?.page }
      }),
    )

    const result = await Effect.runPromise(program)

    expect(result.calls).toBe(2)
    expect(result.page).toBe("The day, written up.")
  })
})
