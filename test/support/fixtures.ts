import { Effect } from "effect"
import type { App, ToolContext } from "../../src/vigil/body/computer/app"
import { makeComputer, type Computer, type ComputerError } from "../../src/vigil/body/computer/computer"
import type { Embedder } from "../../src/vigil/mind/memory/types"
import type { Inbox } from "../../src/vigil/mind/perception/inbox"
import { momentAt, type Moment, type MomentInput } from "../../src/vigil/mind/rhythm/moment"
import type { Model, TickCommit, TickPorts, TurnFiling } from "../../src/vigil/mind/tick/ports"
import { makeMemory, type Memory, type MemoryOptions } from "../../src/vigil/mind/memory/store/memory"
import { initialDrives } from "../../src/vigil/mind/identity/card"
import { wordsOf } from "../../src/shared/text"
import { fixedClock, fixedWorld } from "./ports"

/** The moment most tests live at: one fixed noon, so nothing depends on the wall clock. */
export const NOW = new Date("2026-12-19T12:00:00.000Z")
export const DAY = "2026-12-19"
export const AT = {
  beat: 5,
  worldBeat: 12,
  day: DAY,
  wall: NOW.toISOString(),
  timeOfDay: "08:30",
} satisfies ToolContext["at"]

/** The fixture moment, with any field overridden. */
export const atMoment = (overrides: Partial<MomentInput> = {}): Moment =>
  momentAt({ worldBeat: 12, localBeat: 5, wall: NOW, ...overrides })

/** A mind on the fixed clock, with any option overridden. */
export const testMemory = (options: MemoryOptions = {}): Memory => makeMemory({ now: () => NOW, ...options })

/**
 * A deterministic toy embedder for the semantic path: one axis per concept,
 * and synonyms share an axis, so "alone" lands on "lonely" with no shared
 * word. No model, no network, the same text always the same vector.
 */
const SEMANTIC_AXES: readonly (readonly string[])[] = [
  ["alone", "lonely", "solitude", "isolated"],
  ["volcano", "erupt", "lava", "mountain"],
  ["cat", "feline", "nap", "keyboard"],
]

export const semanticFixtureEmbedder: Embedder = {
  id: "fixture-semantic",
  dimensions: SEMANTIC_AXES.length,
  embed: (text) => {
    const words = new Set(wordsOf(text))
    return SEMANTIC_AXES.map((axis) => axis.filter((word) => words.has(word)).length)
  },
}

/** Tick ports over fakes: the fixture moment, the fixed clock, a fresh mind. */
export const tickPorts = (model: Model, overrides: Partial<TickPorts> = {}): TickPorts => ({
  model,
  memory: testMemory(),
  world: fixedWorld(atMoment()),
  clock: fixedClock(NOW),
  ...overrides,
})

/** Run `condition` between yields until it holds; fibers need turns to progress. */
export const waitFor = (condition: Effect.Effect<boolean>): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt++) {
      if (yield* condition) return
      yield* Effect.yieldNow
    }
    throw new Error("condition never became true")
  })

/** An app that exists but does nothing: enough to be opened by name. */
export const stubApp = (name: string): App => ({ name, summary: name, tools: [] })

/** Invoke one of a computer's tools at the fixed moment. */
export const computerCall = (computer: Computer, name: string, input: unknown = {}) =>
  computer.invoke({ id: `call-${name}`, name, input }, { at: AT })

/** The next input a sense puts in the inbox: wait until something is there, then poll it out. */
export const nextInput = <A>(inbox: Inbox<A>): Effect.Effect<A | undefined> =>
  Effect.gen(function* () {
    yield* inbox.awaitInput()
    const [item] = yield* inbox.drain(1)
    return item
  })

/** An empty autonomic filing for minimal fake ticks. */
export const emptyFiling: TurnFiling = {
  episode: null,
  linger: null,
  openLoops: { add: [], complete: [], abandon: [] },
  focus: null,
  usedRecalls: [],
}

/** A commit that leaves nothing new: for fake ticks that only exercise bookkeeping. */
export const emptyCommit: TickCommit = {
  episode: null,
  linger: null,
  openLoops: { add: [], complete: [], abandon: [] },
  focus: null,
  drives: initialDrives,
  feltAt: NOW.toISOString(),
  touched: [],
}

/**
 * A computer that is on with the named apps open - the state a sense needs
 * before it can hear anything. Opening goes through the same tools production
 * uses, so the tests exercise the real discovery path.
 */
export const poweredComputer = (
  apps: readonly App[] = [],
  open: readonly string[] = apps.map((app) => app.name),
): Effect.Effect<Computer, ComputerError> =>
  Effect.gen(function* () {
    const computer = makeComputer({ apps })
    yield* computerCall(computer, "computer.power", { on: true })
    for (const name of open) yield* computerCall(computer, "computer.open", { app: name })
    return computer
  })
