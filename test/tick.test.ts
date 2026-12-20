import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { BEATS_PER_DAY, momentAt } from "../src/brain/moment"
import { TickError, type Clock, type Model, type TickPorts, type ToolCall } from "../src/brain/ports"
import type { EpisodeToJudge, Subconscious } from "../src/brain/subconscious"
import { runTick } from "../src/brain/tick"
import { makeComputer } from "../src/computer/computer"
import { makeMemory } from "../src/memory/memory"
import { initialDrives } from "../src/self/identity"
import { fixedClock, fixedWorld, scriptedModel } from "./support/ports"
import { DAY, NOW, atMoment, rest, testMemory, tickPorts } from "./support/fixtures"

const moment = atMoment()

const memory = () => testMemory()

const ports = (model: Model, mem = memory()): TickPorts => tickPorts(model, { memory: mem, world: fixedWorld(moment) })

/** Episodes persisted for the tick's day, counted through the public memory API. */
const episodes = (mem: ReturnType<typeof memory>): number => mem.dayPage(DAY)?.episodeCount ?? 0

const fail = (mem = memory()) => (model: Model) => Effect.flip(runTick({}, ports(model, mem)))

describe("tick: one bounded turn of Vigil's life", () => {
  test("a tick that rests with a journal persists exactly one episode", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick(
        {},
        ports(
          scriptedModel({
            calls: [rest({ journal: "I found the lamp." })],
          }),
          mem,
        ),
      ),
    )

    expect(outcome.episode?.summary).toBe("I found the lamp.")
    expect(outcome.episode?.importance).toBe(5)
    expect(outcome.toolCalls).toBe(1)
    expect(episodes(mem)).toBe(1)
  })

  test("a rest missing its payload is refused, so the turn cannot end", async () => {
    const mem = memory()
    const error = await Effect.runPromise(
      fail(mem)(scriptedModel({ calls: [rest({ journal: undefined })] })),
    )

    expect(error.reason).toBe("no-rest")
    expect(mem.dayPage(DAY)).toBeNull()
  })

  test("a turn that ends without rest cannot complete the tick", async () => {
    const error = await Effect.runPromise(fail()(scriptedModel({ text: "I think I am done." })))

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("no-rest")
  })

  test("a truncated turn closes with a failed journal, not a bogus rest", async () => {
    const mem = memory()
    const truncated: Model = { turn: () => Effect.succeed({ truncated: true }) }

    const outcome = await Effect.runPromise(runTick({}, ports(truncated, mem)))

    expect(outcome.rest.journal).toContain("cut off")
    // A failure earns no note to the future and no invented focus.
    expect(outcome.rest.note).toBeUndefined()
    expect(outcome.rest.focus).toBeUndefined()
    expect(outcome.episode?.summary).toContain("cut off")
    expect(episodes(mem)).toBe(1)
  })

  test("a truncated first tick still may not rest before writing its goals", async () => {
    const truncated: Model = { turn: () => Effect.succeed({ truncated: true }) }
    const fresh = atMoment({ livedTicks: 0 })

    const error = await Effect.runPromise(
      Effect.flip(runTick({}, tickPorts(truncated, { memory: memory(), world: fixedWorld(fresh) }))),
    )

    expect(error.reason).toBe("no-rest")
  })

  test("a rest that really happened wins over a truncated report", async () => {
    const resting: Model = {
      turn: (input) =>
        Effect.gen(function* () {
          yield* input.tools.execute(rest({ journal: "I finished it." }))
          return { truncated: true }
        }),
    }

    const outcome = await Effect.runPromise(runTick({}, ports(resting)))

    expect(outcome.rest.journal).toBe("I finished it.")
  })

  test("the turn is capped: the eleventh tool call fails the tick", async () => {
    const mem = memory()
    const calls = Array.from({ length: 11 }, (_, index) => rest({ journal: `journal ${index}` }, `call-${index}`))
    const error = await Effect.runPromise(fail(mem)(scriptedModel({ calls })))

    expect(error.reason).toBe("budget")
    // A failed tick persists nothing, even though an early rest was accepted.
    expect(episodes(mem)).toBe(0)
  })

  test("app calls spend the same budget as rest and the harness tools", async () => {
    const computer = makeComputer({ apps: [] })
    const calls = Array.from({ length: 11 }, (_, index) => ({
      id: `call-${index}`,
      name: "computer.power",
      input: { on: index % 2 === 0 },
    }))
    const error = await Effect.runPromise(
      Effect.flip(
        runTick(
          {},
          {
            model: scriptedModel({ calls }),
            memory: memory(),
            world: { moment: () => Effect.succeed(moment), computer },
            clock: fixedClock(NOW),
          },
        ),
      ),
    )

    expect(error.reason).toBe("budget")
  })

  test("resting twice still persists at most one episode", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick(
        {},
        ports(
          scriptedModel({ calls: [rest({ journal: "first" }, "a")] }, { calls: [rest({ journal: "second" }, "b")] }),
          mem,
        ),
      ),
    )

    expect(outcome.episode?.summary).toBe("first")
    expect(episodes(mem)).toBe(1)
  })

  test("a model failure is a tick failure, not a crash", async () => {
    const broken: Model = {
      turn: () => Effect.fail(new TickError({ reason: "model", message: "the provider exploded" })),
    }
    const error = await Effect.runPromise(fail()(broken))

    expect(error.reason).toBe("model")
  })

  test("a turn that runs past its time limit is interrupted and fails the tick", async () => {
    const slow: Model = { turn: () => Effect.sleep("20 minutes").pipe(Effect.as({})) }

    const program = Effect.gen(function* () {
      const fiber = yield* runTick({}, ports(slow)).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("10 minutes")
      return yield* Fiber.join(fiber)
    })
    const error = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(error.reason).toBe("timeout")
  })

  test("the model receives the assembled working memory and the turn's tools", async () => {
    const mem = memory()
    mem.openThread({ title: "watch the door" })
    const model = scriptedModel({ calls: [rest({})] })

    await Effect.runPromise(runTick({ inbox: [{ source: "operator", text: "a knock" }] }, ports(model, mem)))

    const turn = model.turns[0]
    expect(turn?.context).toContain("watch the door")
    expect(turn?.context).toContain("a knock")
    expect(turn?.tools.specs.map((spec) => spec.name)).toEqual(["rest", "goals", "journal"])
    expect(turn?.prompt).toContain("You wake.")
  })

  test("the effort the turn is asked for follows what holds me", async () => {
    const mem = memory()

    // Nothing holds me yet: a routine beat.
    const routine = scriptedModel({ calls: [rest({})] })
    await Effect.runPromise(runTick({}, ports(routine, mem)))
    expect(routine.turns[0]?.reasoningEffort).toBe("low")

    // A thread holds me: ordinary effort.
    mem.openThread({ title: "watch the door" })
    const held = scriptedModel({ calls: [rest({})] })
    await Effect.runPromise(runTick({}, ports(held, mem)))
    expect(held.turns[0]?.reasoningEffort).toBe("high")

    // A retry of failed work: think harder.
    const retried = scriptedModel({ calls: [rest({})] })
    await Effect.runPromise(runTick({ attempt: 2 }, ports(retried, mem)))
    expect(retried.turns[0]?.reasoningEffort).toBe("max")
  })

  test("what the turn spent is carried out of the tick", async () => {
    const spending: Model = {
      turn: (input) =>
        Effect.gen(function* () {
          yield* input.tools.execute(rest({}))
          return { usage: { input: 12, output: 3, reasoning: 1 } }
        }),
    }

    const outcome = await Effect.runPromise(runTick({}, ports(spending)))

    expect(outcome.usage).toEqual({ input: 12, output: 3, reasoning: 1 })
  })

  test("rest records the note to the future self and the focus as a thread", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick(
        {},
        ports(
          scriptedModel({
            calls: [rest({ journal: "I found the lamp.", note: "the lamp is worth a second look", focus: "the lamp" })],
          }),
          mem,
        ),
      ),
    )

    expect(outcome.note?.text).toBe("the lamp is worth a second look")
    expect(outcome.thread?.title).toBe("the lamp")
    expect(outcome.thread?.status).toBe("open")
    expect(mem.openLoops().map((thread) => thread.title)).toEqual(["the lamp"])
  })

  test("time is intrinsic: even with an empty inbox I wake into my moment and my age", async () => {
    const model = scriptedModel({ calls: [rest({})] })

    await Effect.runPromise(runTick({}, ports(model)))

    const context = model.turns[0]?.context ?? ""
    expect(context).toContain("World beat 12, local beat 5")
    expect(context).toContain("I have existed 12 beats and lived 5")
    expect(context).toContain("2026-12-19")
  })

  test("perceived inputs reach working memory in the order they arrived", async () => {
    const model = scriptedModel({ calls: [rest({})] })

    await Effect.runPromise(
      runTick(
        {
          inbox: [
            { source: "operator", text: "first" },
            { source: "operator", text: "second" },
            { source: "operator", text: "third" },
          ],
        },
        ports(model),
      ),
    )

    const context = model.turns[0]?.context ?? ""
    expect(context.indexOf("first")).toBeGreaterThanOrEqual(0)
    expect(context.indexOf("first")).toBeLessThan(context.indexOf("second"))
    expect(context.indexOf("second")).toBeLessThan(context.indexOf("third"))
  })

  test("what surfaced in working memory is reinforced", async () => {
    const mem = memory()
    const episode = mem.writeEpisode({ summary: "I found the lamp." })
    const before = mem.rememberAbout("lamp").episodes.find((entry) => entry.id === episode.id)?.accessCount ?? 0

    await Effect.runPromise(runTick({ inbox: [{ source: "operator", text: "lamp" }] }, ports(scriptedModel({ calls: [rest({})] }), mem)))

    const after = mem.rememberAbout("lamp").episodes.find((entry) => entry.id === episode.id)?.accessCount ?? 0
    expect(after).toBe(before + 1)
  })

  test("an episode is tagged with the local day, not the wall date", async () => {
    const mem = memory()
    const wall = new Date("2026-12-19T23:59:00.000Z")
    const late = momentAt({
      worldBeat: 5000,
      localBeat: BEATS_PER_DAY,
      wall,
      bornAt: new Date("2026-12-01T08:00:00.000Z"),
    })

    await Effect.runPromise(
      runTick(
        {},
        {
          model: scriptedModel({ calls: [rest({ journal: "the second day" })] }),
          memory: mem,
          world: fixedWorld(late),
          clock: fixedClock(wall),
        },
      ),
    )

    // One full local day after birth, even though the wall clock still says 12-19.
    expect(mem.dayPage("2026-12-02")?.episodeCount).toBe(1)
    expect(mem.dayPage("2026-12-19")).toBeNull()
  })

  test("retrying the same work writes its episode once", async () => {
    const mem = memory()
    const first = await Effect.runPromise(
      runTick({ workKey: "tick:1" }, ports(scriptedModel({ calls: [rest({ journal: "first telling" })] }), mem)),
    )
    const second = await Effect.runPromise(
      runTick({ workKey: "tick:1" }, ports(scriptedModel({ calls: [rest({ journal: "second telling" })] }), mem)),
    )

    expect(second.episode?.id).toBe(first.episode?.id)
    expect(second.episode?.summary).toBe("first telling")
    expect(episodes(mem)).toBe(1)
  })
})

describe("tick: how important the episode was", () => {
  const judged = (importance: number): Pick<Subconscious, "judgeEpisode"> => ({
    judgeEpisode: () => Effect.succeed({ importance, source: "snap" }),
  })

  test("the subconscious judges the episode when rest does not say", async () => {
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] })),
          subconscious: judged(9),
        },
      ),
    )

    expect(outcome.episode?.importance).toBe(9)
  })

  test("the judged importance is asked about the journal, in the light of what was in front of me", async () => {
    const asked: EpisodeToJudge[] = []
    const outcome = await Effect.runPromise(
      runTick(
        { inbox: [{ source: "chat", text: "Nova: did you see the lamp?" }] },
        {
          ...ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] })),
          subconscious: {
            judgeEpisode: (episode) =>
              Effect.sync(() => {
                asked.push(episode)
                return { importance: 6, source: "snap" as const }
              }),
          },
        },
      ),
    )

    expect(outcome.episode?.importance).toBe(6)
    expect(asked).toEqual([{ text: "I found the lamp.", context: ["Chat: Nova: did you see the lamp?"] }])
  })

  test("subconscious always scores importance when rest carries no scoring fields", async () => {
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] })),
          subconscious: judged(9),
        },
      ),
    )

    expect(outcome.episode?.importance).toBe(9)
  })

  test("rest tool schema omits manual importance and valence fields", async () => {
    const model = scriptedModel({ calls: [rest({ journal: "I found the lamp." })] })
    await Effect.runPromise(runTick({}, ports(model)))
    const restDef = model.turns[0]?.tools.specs.find((tool) => tool.name === "rest")
    const props = (restDef?.parameters as { properties?: Record<string, unknown> })?.properties ?? {}
    expect(props.importance).toBeUndefined()
    expect(props.valence).toBeUndefined()
  })

  test("tick uses Snap judgeTick for effort and thread relevance when provided", async () => {
    const model = scriptedModel({ calls: [rest({ journal: "Quiet check." })] })
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(model),
          subconscious: {
            judgeEpisode: () => Effect.succeed({ importance: 6, valence: 0.5, source: "snap" as const, valenceSource: "snap" as const }),
            judgeTick: () =>
              Effect.succeed({
                effort: "low" as const,
                effortSource: "snap" as const,
                relevance: {},
                attentionSource: "heuristic" as const,
              }),
          },
        },
      ),
    )

    expect(outcome.effort).toBe("low")
    expect(outcome.effortSource).toBe("snap")
    expect(outcome.valenceSource).toBe("snap")
    expect(outcome.episode?.valence).toBe(0.5)
    expect(model.turns[0]?.reasoningEffort).toBe("low")
  })

  test("a failing judgment still writes the episode", async () => {
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] })),
          subconscious: { judgeEpisode: () => Effect.die(new Error("snap exploded")) },
        },
      ),
    )

    expect(outcome.episode?.summary).toBe("I found the lamp.")
    expect(outcome.episode?.importance).toBe(5)
  })
})

describe("tick: how I feel", () => {
  test("a tick leaves how I feel in the mind", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick({}, ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] }), mem)),
    )

    expect(mem.drives()).toEqual({ levels: outcome.drives, updatedAt: NOW.toISOString() })
  })

  test("a quiet tick still changes how I feel", async () => {
    const mem = memory()
    await Effect.runPromise(runTick({}, ports(scriptedModel({ calls: [rest({})] }), mem)))

    expect(mem.drives()).not.toBeNull()
  })

  test("what I live through eases the needs it satisfies", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick(
        { inbox: [{ source: "operator", text: "a knock" }, { source: "operator", text: "a voice" }] },
        ports(scriptedModel({ calls: [rest({ journal: "someone came" })] }), mem),
      ),
    )

    expect(outcome.drives.curiosity).toBeLessThan(initialDrives.curiosity)
    expect(outcome.drives.coherence).toBeLessThan(initialDrives.coherence)
  })

  test("the next tick wakes with the drives the last one left behind", async () => {
    const mem = memory()
    const first = await Effect.runPromise(
      runTick({}, ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] }), mem)),
    )

    const second = scriptedModel({ calls: [rest({})] })
    await Effect.runPromise(runTick({}, ports(second, mem)))

    expect(second.turns[0]?.context).toContain("## How I feel right now")
    expect(second.turns[0]?.context).toContain(`coherence ${first.drives.coherence.toFixed(2)}`)
  })

  test("time away raises the drives before I wake", async () => {
    let at = NOW
    const mem = makeMemory({ now: () => at })
    const clock: Clock = { now: () => Effect.succeed(at) }
    const first = await Effect.runPromise(
      runTick({}, { ...ports(scriptedModel({ calls: [rest({})] }), mem), clock }),
    )

    at = new Date(NOW.getTime() + 10 * 60_000)
    const second = scriptedModel({ calls: [rest({})] })
    await Effect.runPromise(runTick({}, { ...ports(second, mem), clock }))

    const shown = /curiosity ([\d.]+)/.exec(second.turns[0]?.context ?? "")
    expect(Number(shown?.[1])).toBeGreaterThan(first.drives.curiosity)
  })

  test("an episode records how the tick felt, even unspoken", async () => {
    const outcome = await Effect.runPromise(
      runTick({}, ports(scriptedModel({ calls: [rest({ journal: "I found the lamp." })] }))),
    )

    expect(outcome.episode?.valence).toBeGreaterThan(0)
    expect(outcome.episode?.valence).toBeLessThanOrEqual(1)
  })

  test("Snap valence wins over drive-delta valence when provided", async () => {
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(scriptedModel({ calls: [rest({ journal: "I lost the lamp." })] })),
          subconscious: {
            judgeEpisode: () =>
              Effect.succeed({ importance: 7, valence: -0.8, source: "snap" as const, valenceSource: "snap" as const }),
          },
        },
      ),
    )

    expect(outcome.episode?.valence).toBe(-0.8)
  })

  test("a failed tick leaves how I feel untouched", async () => {
    const mem = memory()
    await Effect.runPromise(runTick({}, ports(scriptedModel({ calls: [rest({})] }), mem)))
    const saved = mem.drives()

    const error = await Effect.runPromise(fail(mem)(scriptedModel({ text: "I think I am done." })))

    expect(error.reason).toBe("no-rest")
    expect(mem.drives()).toEqual(saved)
  })

  test("the day's energy budget is felt as the energy drive", async () => {
    const outcome = await Effect.runPromise(
      runTick({ energy: 1 }, ports(scriptedModel({ calls: [rest({})] }))),
    )

    expect(outcome.drives.energy).toBe(1)
  })

  test("a lighter budget never quiets a louder need", async () => {
    const without = await Effect.runPromise(runTick({}, ports(scriptedModel({ calls: [rest({})] }))))
    const light = await Effect.runPromise(
      runTick({ energy: 0.1 }, ports(scriptedModel({ calls: [rest({})] }))),
    )

    expect(light.drives.energy).toBe(without.drives.energy)
  })

  test("an unreadable energy is ignored and a wild one is clamped", async () => {
    const without = await Effect.runPromise(runTick({}, ports(scriptedModel({ calls: [rest({})] }))))
    const broken = await Effect.runPromise(
      runTick({ energy: Number.NaN }, ports(scriptedModel({ calls: [rest({})] }))),
    )
    const wild = await Effect.runPromise(
      runTick({ energy: 7 }, ports(scriptedModel({ calls: [rest({})] }))),
    )

    expect(broken.drives.energy).toBe(without.drives.energy)
    expect(wild.drives.energy).toBe(1)
  })
})
