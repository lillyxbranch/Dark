import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Clock, Model, TickPorts, ToolCall, TurnFilerInput } from "../../../src/vigil/mind/tick/ports"
import { TickError } from "../../../src/vigil/mind/tick/ports"
import type { EpisodeToJudge } from "../../../src/vigil/mind/subconscious"
import { applyTickCommit, runTick, WAKE_EFFORT_DRAIN } from "../../../src/vigil/mind/tick/tick"
import { LINGER_STATE_KEY } from "../../../src/vigil/mind/tick/tools"
import { filingPrompt } from "../../../src/vigil/mind/tick/filing"
import { makeComputer } from "../../../src/vigil/body/computer/computer"
import { refuse, type App } from "../../../src/vigil/body/computer/app"
import { inMemoryNotes, makeNotesApp } from "../../../src/vigil/body/computer/apps/notes"
import { makeMemory, type Memory } from "../../../src/vigil/mind/memory/store/memory"
import { initialDrives } from "../../../src/vigil/mind/identity/card"
import { STAGNATION_BEATS } from "../../../src/vigil/mind/tick/working-memory"
import { DAY, NOW, atMoment, emptyFiling, poweredComputer, testMemory, tickPorts } from "../../support/fixtures"
import { fixedWorld, scriptedModel } from "../../support/ports"

const memory = () => testMemory()
const ports = (model: Model, mem = memory()): TickPorts => tickPorts(model, { memory: mem })
const episodes = (mem: Memory): number => mem.dayPage(DAY)?.episodeCount ?? 0

describe("tick: one bounded natural turn of Vigil's life", () => {
  test("a natural turn distills its thought into exactly one episode", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick({}, ports(scriptedModel({ text: "I found the lamp." }), mem)),
    )
    const written = applyTickCommit(mem, outcome.commit)

    expect(written.episode?.summary).toBe("I found the lamp.")
    expect(written.episode?.importance).toBe(5)
    expect(outcome.toolCalls).toBe(0)
    expect(episodes(mem)).toBe(1)
  })

  test("a truncated turn still records an honest episode instead of failing", async () => {
    const mem = memory()
    const truncated: Model = { turn: () => Effect.succeed({ truncated: true }) }

    const outcome = await Effect.runPromise(runTick({}, ports(truncated, mem)))

    expect(applyTickCommit(mem, outcome.commit).episode?.summary).toContain("cut off")
    expect(episodes(mem)).toBe(1)
  })

  test("past the soft tool cap, extra calls are gently refused so the tick still completes and writes memory", async () => {
    const mem = memory()
    const computer = makeComputer({ apps: [] })
    // One call over the default cap: refused, not fatal.
    const calls = Array.from({ length: 11 }, (_, index) => ({
      id: `call-${index}`,
      name: "computer.power",
      input: { on: index % 2 === 0 },
    }))
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          model: scriptedModel({ calls, text: "Pausing here." }),
          memory: mem,
          world: { moment: () => Effect.succeed(atMoment()), computer },
          clock: { now: () => Effect.succeed(NOW) },
        },
      ),
    )
    applyTickCommit(mem, outcome.commit)

    expect(outcome.toolCalls).toBe(11)
    expect(episodes(mem)).toBe(1)
  })

  test("ignoring the soft cap repeatedly hits the runaway ceiling and aborts with budget", async () => {
    const mem = memory()
    const computer = makeComputer({ apps: [] })
    // Five past the cap is the hard ceiling: the sixteenth call aborts.
    const calls = Array.from({ length: 16 }, (_, index) => ({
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
            memory: mem,
            world: { moment: () => Effect.succeed(atMoment()), computer },
            clock: { now: () => Effect.succeed(NOW) },
          },
        ),
      ),
    )

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("budget")
    expect(episodes(mem)).toBe(0)
  })

  test("the model receives split stable/volatile working memory with zero brain-CRUD tools", async () => {
    const mem = memory()
    mem.openThread({ title: "watch the door" })
    const model = scriptedModel({ text: "Listening." })

    await Effect.runPromise(runTick({ inbox: [{ source: "operator", text: "a knock" }] }, ports(model, mem)))

    const turn = model.turns[0]
    expect(turn?.prompt).toContain("watch the door")
    expect(turn?.prompt).toContain("a knock")
    expect(turn?.tools.specs).toEqual([])
    expect(turn?.prompt).toContain("You wake.")
  })

  test("across two steps a changing day page changes the user message, never the system prefix", async () => {
    const mem = memory()
    mem.writeEpisode({ summary: "the lamp was quiet", ts: `${DAY}T08:00:00.000Z` })
    const morning = scriptedModel({ text: "One." })
    await Effect.runPromise(runTick({}, ports(morning, mem)))

    mem.writeEpisode({ summary: "the lamp hummed", ts: `${DAY}T09:00:00.000Z` })
    const afternoon = scriptedModel({ text: "Two." })
    await Effect.runPromise(runTick({}, ports(afternoon, mem)))

    expect(afternoon.turns[0]?.context).toBe(morning.turns[0]?.context)
    expect(morning.turns[0]?.prompt).toContain("the lamp was quiet")
    expect(afternoon.turns[0]?.prompt).toContain("the lamp hummed")
  })

  test("the effort the turn is asked for follows what holds me", async () => {
    const mem = memory()

    const routine = scriptedModel({ text: "Quiet." })
    await Effect.runPromise(runTick({}, ports(routine, mem)))
    expect(routine.turns[0]?.reasoningEffort).toBe("low")

    mem.openThread({ title: "watch the door" })
    const held = scriptedModel({ text: "Watching." })
    await Effect.runPromise(runTick({}, ports(held, mem)))
    expect(held.turns[0]?.reasoningEffort).toBe("high")

    const retried = scriptedModel({ text: "Trying again." })
    await Effect.runPromise(runTick({ attempt: 2 }, ports(retried, mem)))
    expect(retried.turns[0]?.reasoningEffort).toBe("max")
  })

  test("what the turn spent is carried out of the tick", async () => {
    const spending: Model = {
      turn: () => Effect.succeed({ text: "Lived.", usage: { input: 12, output: 3, reasoning: 1, cached: 8 } }),
    }

    const outcome = await Effect.runPromise(runTick({}, ports(spending)))

    expect(outcome.usage).toEqual({ input: 12, output: 3, reasoning: 1, cached: 8 })
    // The tick measures itself: a whole turn's wall time is always reported.
    expect(typeof outcome.durationMs).toBe("number")
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0)
  })

  test("autonomic filing keeps a lingering thought in state, never a note, and it surfaces once", async () => {
    const mem = memory()
    const lamp = mem.openThread({ title: "the lamp" })
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(scriptedModel({ text: "I looked closely at the lamp." }), mem),
          filer: {
            file: () =>
              Effect.succeed({
                episode: "I found the lamp.",
                linger: "the lamp is worth a second look",
                openLoops: { add: [], complete: [], abandon: [] },
                focus: "the lamp",
                usedRecalls: [],
              }),
          },
        },
      ),
    )
    const written = applyTickCommit(mem, outcome.commit)

    expect(written.linger).toBe("the lamp is worth a second look")
    expect(mem.currentNotes()).toEqual([])
    expect(mem.readState(LINGER_STATE_KEY)).toBe("the lamp is worth a second look")
    expect(written.thread?.id).toBe(lamp.id)
    expect(mem.openLoops().map((t) => t.title)).toEqual(["the lamp"])

    const next = scriptedModel({ text: "Looking again." })
    const carried = await Effect.runPromise(runTick({}, ports(next, mem)))
    expect(next.turns[0]?.prompt).toContain("## Still on my mind")
    expect(next.turns[0]?.prompt).toContain("the lamp is worth a second look")

    // The thought carries into one moment only: the next commit lets it go.
    applyTickCommit(mem, carried.commit)
    const after = scriptedModel({ text: "Quiet." })
    await Effect.runPromise(runTick({}, ports(after, mem)))
    expect(after.turns[0]?.prompt).not.toContain("## Still on my mind")
  })

  test("a loop filing adds this turn is held by title, never carried as a fake id", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(scriptedModel({ text: "I should keep an eye on the door." }), mem),
          filer: {
            file: () =>
              Effect.succeed({
                episode: null,
                linger: null,
                openLoops: {
                  add: [{ title: "watch the door", summary: "it keeps moving" }],
                  complete: [],
                  abandon: [],
                },
                focus: "watch the door",
                usedRecalls: [],
              }),
          },
        },
      ),
    )

    // The just-added loop is provisional: nothing carries it as a stored id.
    expect(outcome.commit.focus).toMatchObject({ pending: true, title: "watch the door" })
    expect(outcome.focus).toMatchObject({ pending: true, title: "watch the door" })
    expect(outcome.focus?.id).toBeUndefined()

    const written = applyTickCommit(mem, outcome.commit)
    expect(written.thread?.title).toBe("watch the door")
    expect(written.thread?.id).toBe(mem.openLoops()[0]?.id)
    expect(mem.openLoops().map((thread) => thread.title)).toEqual(["watch the door"])
  })

  test("the filing remembers the input of what the turn did", async () => {
    const mem = memory()
    const computer = await Effect.runPromise(poweredComputer([makeNotesApp({ store: inMemoryNotes() })]))
    const filed: TurnFilerInput[] = []
    const model = scriptedModel(
      { calls: [{ id: "call-1", name: "notes.write", input: { title: "lamp", text: "the lamp hums" } }] },
      { text: "I wrote down what the lamp does." },
    )

    await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(model, mem),
          world: { moment: () => Effect.succeed(atMoment()), computer },
          filer: {
            file: (input) =>
              Effect.sync(() => {
                filed.push(input)
                return emptyFiling
              }),
          },
        },
      ),
    )

    const seen = filed[0]
    if (seen === undefined) throw new Error("the filer never ran")
    const action = seen.actions.find((entry) => entry.name === "notes.write")
    expect(action?.input).toEqual({ title: "lamp", text: "the lamp hums" })
    expect(filingPrompt(seen)).toContain("the lamp hums")
  })

  test("perceived inputs reach working memory in the order they arrived", async () => {
    const model = scriptedModel({ text: "Heard them." })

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

    const prompt = model.turns[0]?.prompt ?? ""
    expect(prompt.indexOf("first")).toBeGreaterThanOrEqual(0)
    expect(prompt.indexOf("first")).toBeLessThan(prompt.indexOf("second"))
    expect(prompt.indexOf("second")).toBeLessThan(prompt.indexOf("third"))
  })

  test("what the turn used is reinforced", async () => {
    const mem = memory()
    const episode = mem.writeEpisode({ summary: "I found the lamp." })
    const before = mem.rememberAbout("lamp").episodes.find((entry) => entry.id === episode.id)?.accessCount ?? 0

    const outcome = await Effect.runPromise(
      runTick({ inbox: [{ source: "operator", text: "lamp" }] }, ports(scriptedModel({ text: "I found the lamp." }), mem)),
    )
    applyTickCommit(mem, outcome.commit)

    const after = mem.rememberAbout("lamp").episodes.find((entry) => entry.id === episode.id)?.accessCount ?? 0
    expect(after).toBeGreaterThan(before)
  })
})

describe("tick: one recall, shared fairly", () => {
  test("two inputs with disjoint memories both appear in working memory", async () => {
    const mem = memory()
    mem.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })
    mem.writeEpisode({ summary: "the ocean roared", ts: "2026-12-19T10:00:00.000Z" })
    const model = scriptedModel({ text: "Heard both." })

    await Effect.runPromise(
      runTick(
        {
          inbox: [
            { source: "operator", text: "lamp" },
            { source: "operator", text: "ocean" },
          ],
        },
        ports(model, mem),
      ),
    )

    const prompt = model.turns[0]?.prompt ?? ""
    expect(prompt).toContain("the lamp flickered")
    expect(prompt).toContain("the ocean roared")
  })

  test("prompt snapshot: what Vigil wakes to with two cues sharing one recall", async () => {
    const mem = memory()
    mem.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })
    mem.writeEpisode({ summary: "the ocean roared", ts: "2026-12-19T10:00:00.000Z" })
    const model = scriptedModel({ text: "Heard both." })

    await Effect.runPromise(
      runTick(
        {
          inbox: [
            { source: "operator", text: "lamp" },
            { source: "operator", text: "ocean" },
          ],
        },
        ports(model, mem),
      ),
    )

    expect(model.turns[0]?.prompt).toMatchSnapshot()
  })

  test("memory is recalled once per tick, however many cues it hears", async () => {
    const mem = memory()
    const calls: (string | readonly string[])[] = []
    const spied = {
      ...mem,
      recall: (query: string | readonly string[], k: number) => {
        calls.push(query)
        return mem.recall(query, k)
      },
    }

    await Effect.runPromise(
      runTick(
        {
          inbox: [
            { source: "operator", text: "lamp" },
            { source: "operator", text: "ocean" },
          ],
        },
        tickPorts(scriptedModel({ text: "Heard them." }), { memory: spied }),
      ),
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(["lamp", "ocean"])
  })

  test("quiet beats free-associate from the loudest drive", async () => {
    const mem = memory()
    mem.writeEpisode({ summary: "A quiet spark of curiosity in the room." })
    const model = scriptedModel({ text: "Wondering." })

    await Effect.runPromise(
      runTick(
        { drives: { ...initialDrives, curiosity: 0.9, energy: 0.2 } },
        ports(model, mem),
      ),
    )

    expect(model.turns[0]?.prompt).toContain("## What comes to mind")
    expect(model.turns[0]?.prompt).toContain("A quiet spark of curiosity in the room.")
  })

  test("Snap judges the same pool working memory draws from", async () => {
    const mem = memory()
    mem.writeEpisode({ summary: "the lamp flickered", ts: "2026-12-19T10:00:00.000Z" })
    mem.writeEpisode({ summary: "the ocean roared", ts: "2026-12-19T10:00:00.000Z" })
    const judged: string[][] = []

    await Effect.runPromise(
      runTick(
        {
          inbox: [
            { source: "operator", text: "lamp" },
            { source: "operator", text: "ocean" },
          ],
        },
        {
          ...ports(scriptedModel({ text: "Thinking." }), mem),
          subconscious: {
            judgeEpisode: () =>
              Effect.succeed({ importance: 5, source: "heuristic" as const, valenceSource: "heuristic" as const }),
            judgeTick: (tick) => {
              judged.push((tick.recalls ?? []).map((hit) => hit.text))
              return Effect.succeed({
                effortSource: "heuristic" as const,
                attentionSource: "heuristic" as const,
                relevance: {},
              })
            },
          },
        },
      ),
    )

    expect(judged[0]).toContain("the lamp flickered")
    expect(judged[0]).toContain("the ocean roared")
  })
})

describe("tick: Snap reweights recall", () => {
  test("an abstention halves instead of zeroing: a strong memory Snap passed on still outranks a weak one it liked", async () => {
    const mem = memory()
    mem.writeEpisode({ summary: "the bright lamp", importance: 10, ts: "2026-12-19T10:00:00.000Z" })
    mem.writeEpisode({ summary: "the faint ocean", importance: 1, ts: "2026-12-19T10:00:00.000Z" })
    const model = scriptedModel({ text: "Weighing." })
    let lampId = ""
    let oceanId = ""
    for (const hit of mem.recall(["lamp", "ocean"], 20)) {
      if (hit.text === "the bright lamp") lampId = hit.id
      if (hit.text === "the faint ocean") oceanId = hit.id
    }
    expect(lampId).not.toBe("")
    expect(oceanId).not.toBe("")

    await Effect.runPromise(
      runTick(
        {
          inbox: [
            { source: "operator", text: "lamp" },
            { source: "operator", text: "ocean" },
          ],
        },
        {
          ...ports(model, mem),
          subconscious: {
            judgeEpisode: () =>
              Effect.succeed({ importance: 5, source: "heuristic" as const, valenceSource: "heuristic" as const }),
            judgeTick: () =>
              Effect.succeed({
                effortSource: "heuristic" as const,
                attentionSource: "heuristic" as const,
                relevance: {},
                recallScores: { [lampId]: 0, [oceanId]: 1 },
              }),
          },
        },
      ),
    )

    const prompt = model.turns[0]?.prompt ?? ""
    expect(prompt).toContain("the bright lamp")
    expect(prompt).toContain("the faint ocean")
    expect(prompt.indexOf("the bright lamp")).toBeLessThan(prompt.indexOf("the faint ocean"))
  })
})

describe("tick: Snap subconscious judgments", () => {
  test("judgeEpisode scores importance and valence from the filed episode and inbox context", async () => {
    const asked: EpisodeToJudge[] = []
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick(
        { inbox: [{ source: "chat", text: "Nova: did you see the lamp?" }] },
        {
          ...ports(scriptedModel({ text: "I found the lamp." }), mem),
          subconscious: {
            judgeEpisode: (episode) =>
              Effect.sync(() => {
                asked.push(episode)
                return { importance: 8, valence: 0.5, source: "snap" as const, valenceSource: "snap" as const }
              }),
          },
        },
      ),
    )

    const written = applyTickCommit(mem, outcome.commit)
    expect(written.episode?.importance).toBe(8)
    expect(written.episode?.valence).toBe(0.5)
    expect(outcome.valenceSource).toBe("snap")
    expect(asked).toEqual([{ text: "I found the lamp.", context: ["Chat: Nova: did you see the lamp?"] }])
  })

  test("tick uses Snap judgeTick for effort and pace when provided", async () => {
    const model = scriptedModel({ text: "Quiet check." })
    const outcome = await Effect.runPromise(
      runTick(
        {},
        {
          ...ports(model),
          subconscious: {
            judgeEpisode: () =>
              Effect.succeed({ importance: 6, valence: 0.5, source: "snap" as const, valenceSource: "snap" as const }),
            judgeTick: () =>
              Effect.succeed({
                effort: "low" as const,
                effortSource: "snap" as const,
                pace: "quiet" as const,
                paceSource: "snap" as const,
                relevance: {},
                attentionSource: "heuristic" as const,
              }),
          },
        },
      ),
    )

    expect(outcome.effort).toBe("low")
    expect(outcome.effortSource).toBe("snap")
    expect(outcome.pace).toBe("quiet")
    expect(model.turns[0]?.reasoningEffort).toBe("low")
  })
})

describe("tick: how I feel", () => {
  test("a tick persists updated drives and time away raises them before next wake", async () => {
    let at = NOW
    const mem = makeMemory({ now: () => at })
    const clock: Clock = { now: () => Effect.succeed(at) }
    const first = await Effect.runPromise(
      runTick({}, { ...ports(scriptedModel({ text: "I found the lamp." }), mem), clock }),
    )
    applyTickCommit(mem, first.commit)

    expect(mem.drives()).toEqual({ levels: first.commit.drives, updatedAt: NOW.toISOString() })

    at = new Date(NOW.getTime() + 10 * 60_000)
    const second = await Effect.runPromise(
      runTick({}, { ...ports(scriptedModel({ text: "Still here." }), mem), clock }),
    )
    expect(second.commit.drives.curiosity).toBeGreaterThan(first.commit.drives.curiosity * 0.9)
  })
})

describe("tick: the day's budget as felt fatigue", () => {
  test("a depleted breath makes the turn feel exhausted, and energy is never forced below where it was", async () => {
    const before = { ...initialDrives, energy: 0.3 }
    const model = scriptedModel({ text: "I am spent." })

    const outcome = await Effect.runPromise(runTick({ drives: before, energy: 1 }, ports(model)))

    expect(model.turns[0]?.prompt).toContain("energy feels burning")
    expect(outcome.commit.drives.energy).toBeGreaterThanOrEqual(before.energy)
  })

  test("a full budget never forces energy down", async () => {
    const before = { ...initialDrives, energy: 0.7 }
    const noBudget = await Effect.runPromise(
      runTick({ drives: before }, ports(scriptedModel({ text: "Quiet." }))),
    )
    const fullBudget = await Effect.runPromise(
      runTick({ drives: before, energy: 0 }, ports(scriptedModel({ text: "Quiet." }))),
    )

    expect(fullBudget.commit.drives).toEqual(noBudget.commit.drives)
  })
})

describe("tick: what living frustrates", () => {
  const runWith = (computer: ReturnType<typeof makeComputer>, calls: readonly ToolCall[]) =>
    Effect.runPromise(
      runTick(
        {},
        {
          model: scriptedModel({ calls }),
          memory: memory(),
          world: { moment: () => Effect.succeed(atMoment()), computer },
          clock: { now: () => Effect.succeed(NOW) },
        },
      ),
    )

  const amazonRefuses: App = {
    name: "amazon",
    summary: "the store",
    tools: [
      {
        name: "amazon.request",
        description: "Ask for something.",
        handler: () => Effect.succeed(refuse("The world will not take that order.")),
      },
    ],
  }

  test("a refused tool call puts survival on edge", async () => {
    const computer = makeComputer({ apps: [] })
    const refused = await runWith(computer, [
      { id: "power-1", name: "computer.power", input: { on: true } },
      { id: "power-2", name: "computer.power", input: { on: true } },
    ])
    const uneventful = await Effect.runPromise(
      runTick({}, ports(scriptedModel({ text: "I rest." }))),
    )

    expect(refused.commit.drives.survival).toBeGreaterThan(uneventful.commit.drives.survival)
  })

  test("a failed order stings more than a plain refusal", async () => {
    const ordering = makeComputer({
      apps: [amazonRefuses],
      initialState: { powered: true, access: true, discovered: ["amazon"] },
    })
    const failedOrder = await runWith(ordering, [
      { id: "order-1", name: "amazon.request", input: {} },
    ])
    const plainRefusal = await runWith(makeComputer({ apps: [] }), [
      { id: "power-1", name: "computer.power", input: { on: true } },
      { id: "power-2", name: "computer.power", input: { on: true } },
    ])

    expect(failedOrder.commit.drives.survival).toBeGreaterThan(plainRefusal.commit.drives.survival)
  })

  test("a stagnation streak bores curiosity", async () => {
    const live = async (focusStreak: number) => {
      const mem = memory()
      const thread = mem.openThread({ title: "map the room" })
      return Effect.runPromise(
        runTick({ focus: thread, focusStreak }, ports(scriptedModel({ text: "Still mapping." }), mem)),
      )
    }

    const bored = await live(STAGNATION_BEATS)
    const fresh = await live(0)

    expect(bored.commit.drives.curiosity).toBeGreaterThan(fresh.commit.drives.curiosity)
  })

  test("a focus held too long yields to a livelier goal while staying open", async () => {
    const mem = memory()
    const stale = mem.openThread({ title: "watch the door" })
    const lively = mem.openThread({ title: "learn the lamp" })
    const focusAt = async (focusStreak: number) =>
      (await Effect.runPromise(
        runTick({ focus: stale, focusStreak }, ports(scriptedModel({ text: "Thinking." }), mem)),
      )).focus?.id

    expect(await focusAt(STAGNATION_BEATS)).toBe(stale.id)
    expect(await focusAt(STAGNATION_BEATS * 2)).toBe(lively.id)
    // Attention moved, not memory: the old goal is still an open loop.
    expect(mem.openLoops().map((goal) => goal.id)).toContain(stale.id)
  })
})

describe("tick: the body's sleepiness", () => {
  test("sleepiness is felt in the drive line and kept in the record", async () => {
    const model = scriptedModel({ text: "The dark is heavy." })
    const outcome = await Effect.runPromise(runTick({ sleepiness: 0.7 }, ports(model)))

    expect(model.turns[0]?.prompt).toContain("sleepiness feels aching")
    expect(outcome.commit.drives.sleepiness).toBe(0.7)
  })

  test("a body with no sleepiness says nothing about it", async () => {
    const model = scriptedModel({ text: "Clear-headed." })
    await Effect.runPromise(runTick({}, ports(model)))
    expect(model.turns[0]?.prompt).not.toContain("sleepiness")
  })

  test("staying awake past the threshold frays coherence and spends energy", async () => {
    const at = async (wakeEffort: number) =>
      Effect.runPromise(
        runTick({ wakeEffort, sleepiness: 0.6 }, ports(scriptedModel({ text: "I keep my eyes open." }))),
      )
    const resisting = await at(0)
    const strained = await at(1)

    expect(strained.commit.drives.coherence).toBeGreaterThan(resisting.commit.drives.coherence)
    expect(strained.commit.drives.energy).toBeGreaterThan(resisting.commit.drives.energy)
    // The drain is bounded: a full overrun moves each need by its constant, no more.
    expect(strained.commit.drives.coherence - resisting.commit.drives.coherence).toBeLessThanOrEqual(
      WAKE_EFFORT_DRAIN.coherence + 1e-9,
    )
    // Sleepiness itself is the body's reading, not something resistance changes.
    expect(strained.commit.drives.sleepiness).toBe(0.6)
  })
})
