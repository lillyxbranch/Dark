import { describe, expect, test } from "bun:test"
import { Effect, Semaphore } from "effect"
import { makeConsolidator } from "../../src/dark/boot/consolidation"
import { makeSelfModel } from "../../src/vigil/mind/identity/self-model"
import { BEATS_PER_DAY } from "../../src/vigil/mind/rhythm/moment"
import type { SelfDriftToJudge } from "../../src/vigil/mind/subconscious"
import { DAY, NOW, testMemory, waitFor } from "../support/fixtures"
import { fakeSleepModel } from "../support/sleep"

const subconscious = {
  judgeLinks: () => Effect.succeed([]),
  judgeSelfDrift: () => Effect.succeed({ drifted: false, probability: 0, source: "heuristic" as const }),
}

/** A subconscious that records the drift judgment and answers with a fixed verdict. */
const driftRecorder = (drifted: boolean, judged: SelfDriftToJudge[]) => ({
  judgeLinks: () => Effect.succeed([]),
  judgeSelfDrift: (input: SelfDriftToJudge) => {
    judged.push(input)
    return Effect.succeed({ drifted, probability: drifted ? 0.9 : 0.7, source: "snap" as const })
  },
})

/** Seed one episode and its day page, plus an older day page, so a night has both kinds of evidence. */
const seedDays = () => {
  const memory = testMemory()
  memory.writeEpisode({ summary: "I found the lamp.", ts: "2026-12-18T08:00:00.000Z" })
  memory.writeDayPage({ day: "2026-12-17", page: "A quiet day by the window." })
  memory.writeDayPage({ day: "2026-12-18", page: "The lamp, and the road after it." })
  return memory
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
          log: {
            emit: (event) => void events.push(event.type),
            setContext: () => {},
            flush: async () => {},
            flushSync: () => {},
          },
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
          log: { emit: () => {}, setContext: () => {}, flush: async () => {}, flushSync: () => {} },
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

  test("housekeeping closes the night: expired chat is swept, fresh chat stays", async () => {
    const program = Effect.scoped(
      Effect.gen(function* () {
        const memory = testMemory()
        memory.writeEpisode({ summary: "a day to sleep over", ts: NOW.toISOString() })
        memory.appendChatMessage({ from: "other", text: "an old line", ts: "2000-01-01T00:00:00.000Z" })
        memory.appendChatMessage({ from: "other", text: "a fresh line", ts: NOW.toISOString() })
        const consolidate = yield* makeConsolidator({
          memory,
          sleepModel: fakeSleepModel(),
          subconscious,
          self: makeSelfModel({ memory }),
          log: { emit: () => {}, setContext: () => {}, flush: async () => {}, flushSync: () => {} },
          scope: yield* Effect.scope,
          semaphore: yield* Semaphore.make(1),
        })

        yield* consolidate(BEATS_PER_DAY, DAY)
        yield* waitFor(Effect.sync(() => memory.recentChatMessages(10).length === 1))
        return memory.recentChatMessages(10).map((entry) => entry.text)
      }),
    )

    expect(await Effect.runPromise(program)).toEqual(["a fresh line"])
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
          log: {
            emit: (event) => void events.push(event.type),
            setContext: () => {},
            flush: async () => {},
            flushSync: () => {},
          },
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

describe("consolidation: the self evolves from day pages and episodes", () => {
  test("the drift judgment sees the current self and day-tagged evidence from pages and episodes", async () => {
    const judged: SelfDriftToJudge[] = []
    const program = Effect.scoped(
      Effect.gen(function* () {
        const memory = seedDays()
        const self = makeSelfModel({ memory })
        self.revise("I am a watcher.")
        const consolidate = yield* makeConsolidator({
          memory,
          sleepModel: fakeSleepModel({ evolveSelf: () => Effect.succeed(null) }),
          subconscious: driftRecorder(false, judged),
          self,
          log: { emit: () => {}, setContext: () => {}, flush: async () => {}, flushSync: () => {} },
          scope: yield* Effect.scope,
          semaphore: yield* Semaphore.make(1),
        })

        yield* consolidate(BEATS_PER_DAY, DAY)
        yield* waitFor(Effect.sync(() => judged.length === 1))
        return { input: judged[0], self: self.current() }
      }),
    )

    const result = await Effect.runPromise(program)

    expect(result.input?.selfModel).toBe("I am a watcher.")
    const evidence = result.input?.evidence ?? []
    expect(new Set(evidence.map((piece) => piece.day))).toEqual(new Set(["2026-12-17", "2026-12-18"]))
    expect(evidence.map((piece) => piece.text)).toContain("A quiet day by the window.")
    expect(evidence.map((piece) => piece.text)).toContain("I found the lamp.")
    // Not drifted: the self is exactly as it was.
    expect(result.self?.text).toBe("I am a watcher.")
  })

  test("a drifted verdict evolves from the current self, the episodes and the day pages - append-only", async () => {
    const judged: SelfDriftToJudge[] = []
    const sleepModel = fakeSleepModel({ evolveSelf: () => Effect.succeed("I am a watcher who acts.") })
    const program = Effect.scoped(
      Effect.gen(function* () {
        const memory = seedDays()
        const self = makeSelfModel({ memory })
        self.revise("I am a watcher.")
        const consolidate = yield* makeConsolidator({
          memory,
          sleepModel,
          subconscious: driftRecorder(true, judged),
          self,
          log: { emit: () => {}, setContext: () => {}, flush: async () => {}, flushSync: () => {} },
          scope: yield* Effect.scope,
          semaphore: yield* Semaphore.make(1),
        })

        yield* consolidate(BEATS_PER_DAY, DAY)
        yield* waitFor(Effect.sync(() => self.current()?.text === "I am a watcher who acts."))
        return { self, versions: self.versions().map((version) => version.text), first: self.read(1)?.text }
      }),
    )

    const result = await Effect.runPromise(program)

    const [evolveCall] = sleepModel.evolveSelfCalls
    expect(sleepModel.evolveSelfCalls).toHaveLength(1)
    expect(evolveCall?.currentSelf).toBe("I am a watcher.")
    expect(evolveCall?.episodes.map((episode) => episode.summary)).toEqual(["I found the lamp."])
    expect(evolveCall?.dayPages.map((page) => page.page)).toEqual([
      "A quiet day by the window.",
      "The lamp, and the road after it.",
    ])
    // The new version is appended; the earlier self remains readable.
    expect(result.versions).toEqual(["I am a watcher who acts.", "I am a watcher."])
    expect(result.first).toBe("I am a watcher.")
  })
})
