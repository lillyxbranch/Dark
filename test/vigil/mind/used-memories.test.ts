import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeMemory, type Episode, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { stabilityDays } from "../../../src/vigil/mind/memory/retrieval/ranking"
import { BEATS_PER_DAY } from "../../../src/vigil/mind/rhythm/moment"
import type { TickPorts, TurnFilerInput, TurnFiling } from "../../../src/vigil/mind/tick/ports"
import { applyTickCommit, runTick } from "../../../src/vigil/mind/tick/tick"
import { atMoment, emptyFiling, NOW, tickPorts } from "../../support/fixtures"
import { fixedClock, fixedWorld, scriptedModel } from "../../support/ports"

/** A mind living on a local beat clock the test advances by hand. */
const livingMemory = (beat: () => number): Memory =>
  makeMemory({ now: () => NOW, localBeat: beat })

const portsAt = (memory: Memory, moment = atMoment()): TickPorts =>
  tickPorts(scriptedModel({ text: "I sit quietly." }), {
    memory,
    world: fixedWorld(moment),
    clock: fixedClock(NOW),
  })

const accessCount = (memory: Memory, id: string): number =>
  memory.recentEpisodes(1000).find((episode) => episode.id === id)?.accessCount ?? -1

describe("used memories: only what the turn used is strengthened", () => {
  test("a tick with five recalls and none used leaves access counts unchanged", async () => {
    const memory = livingMemory(() => 0)
    const ids = Array.from(
      { length: 6 },
      (_, index) => memory.writeEpisode({ summary: `lamp ${index}`, importance: 5 }).id,
    )

    const outcome = await Effect.runPromise(
      runTick(
        { inbox: [{ source: "operator", text: "lamp" }] },
        portsAt(memory),
      ),
    )
    applyTickCommit(memory, outcome.commit)

    for (const id of ids) expect(accessCount(memory, id)).toBe(0)
  })

  test("a used recall is strengthened exactly once, however often the filer names it", async () => {
    const memory = livingMemory(() => 0)
    const episode = memory.writeEpisode({ summary: "lamp", importance: 5 })

    const filing: TurnFiling = { ...emptyFiling, usedRecalls: [episode.id, episode.id] }
    const outcome = await Effect.runPromise(
      runTick(
        { inbox: [{ source: "operator", text: "lamp" }] },
        {
          ...portsAt(memory),
          filer: { file: () => Effect.succeed(filing) },
        },
      ),
    )
    applyTickCommit(memory, outcome.commit)

    expect(accessCount(memory, episode.id)).toBe(1)
  })

  test("a recall whose text clearly overlaps the thought counts as used", async () => {
    const memory = livingMemory(() => 0)
    const used = memory.writeEpisode({ summary: "the lamp would not turn on", importance: 5 })
    const unused = memory.writeEpisode({ summary: "the window is cold", importance: 5 })

    const outcome = await Effect.runPromise(
      runTick(
        { inbox: [{ source: "operator", text: "the lamp would not turn on the window" }] },
        {
          ...portsAt(memory),
          model: scriptedModel({ text: "I tried the lamp again; it would not turn on." }),
        },
      ),
    )
    applyTickCommit(memory, outcome.commit)

    expect(accessCount(memory, used.id)).toBe(1)
    expect(accessCount(memory, unused.id)).toBe(0)
  })

  test("the filer sees each recall's stable id", async () => {
    const memory = livingMemory(() => 0)
    const episode = memory.writeEpisode({ summary: "lamp", importance: 5 })
    const seen: TurnFilerInput[] = []

    await Effect.runPromise(
      runTick(
        { inbox: [{ source: "operator", text: "lamp" }] },
        {
          ...portsAt(memory),
          filer: {
            file: (input) =>
              Effect.sync(() => {
                seen.push(input)
                return emptyFiling
              }),
          },
        },
      ),
    )

    expect(seen[0]?.recalls).toContainEqual({ id: episode.id, text: "lamp" })
  })

  test("a second touch on the same local day adds less than the first", () => {
    let beat = 10
    const memory = livingMemory(() => beat)
    const episode = memory.writeEpisode({ summary: "lamp", importance: 5 })

    const first = memory.touch(episode.id) as Episode
    beat = 12
    const second = memory.touch(episode.id) as Episode
    beat = 10 + BEATS_PER_DAY
    const third = memory.touch(episode.id) as Episode

    const firstGain = first.strength - episode.strength
    const secondGain = second.strength - first.strength
    const spacedGain = third.strength - second.strength
    expect(secondGain).toBeLessThan(firstGain)
    // The same count of touches, a day apart, is worth more than one right after.
    expect(spacedGain).toBeGreaterThan(secondGain)
  })

  test("a hundred ticks no longer keep the same top five memories", async () => {
    let beat = 0
    const memory = livingMemory(() => beat)
    for (let index = 0; index < 5; index++) {
      memory.writeEpisode({ summary: `lamp seed ${index}`, importance: 10 })
    }
    const seeds = memory.recall("lamp", 5).map((hit) => hit.id)
    expect(seeds).toHaveLength(5)

    for (let tick = 0; tick < 100; tick++) {
      beat = (tick + 1) * BEATS_PER_DAY
      // Life goes on: a new experience now and then, none of the old ones used.
      if (tick % 5 === 0) memory.writeEpisode({ summary: `lamp day ${tick}`, importance: 1 })
      const outcome = await Effect.runPromise(
        runTick(
          { inbox: [{ source: "operator", text: "lamp" }] },
          portsAt(memory, atMoment({ localBeat: beat, worldBeat: beat, livedTicks: tick })),
        ),
      )
      applyTickCommit(memory, outcome.commit)
    }

    const top = memory.recall("lamp", 5).map((hit) => hit.id)
    expect(top).not.toEqual(seeds)
    for (const seed of seeds) expect(top).not.toContain(seed)
  }, { timeout: 30_000 })
})

describe("stability: use reinforces, but with diminishing returns", () => {
  test("the hundredth access adds far less than the first", () => {
    const first = stabilityDays(0.5, 1) - stabilityDays(0.5, 0)
    const hundredth = stabilityDays(0.5, 100) - stabilityDays(0.5, 99)

    expect(hundredth).toBeLessThan(first)
    // A memory used a hundred times is more stable, never a hundred times.
    expect(stabilityDays(0.5, 100)).toBeLessThan(stabilityDays(0.5, 0) * 10)
  })
})
