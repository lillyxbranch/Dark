import { Effect } from "effect"
import type { App, ToolContext } from "../../src/computer/app"
import { makeComputer, type Computer, type ComputerError } from "../../src/computer/computer"
import type { Inbox } from "../../src/brain/inbox"
import { momentAt, type Moment, type MomentInput } from "../../src/brain/moment"
import type { Model, RestInput, TickPorts, ToolCall } from "../../src/brain/ports"
import { makeMemory, type Memory, type MemoryOptions } from "../../src/memory/memory"
import { fixedClock, fixedWorld } from "./ports"

/** The moment most tests live at: one fixed noon, so nothing depends on the wall clock. */
export const NOW = new Date("2026-12-19T12:00:00.000Z")
export const DAY = "2026-12-19"
export const AT = { beat: 5, worldBeat: 12, day: DAY, wall: NOW.toISOString() } satisfies ToolContext["at"]

/** The fixture moment, with any field overridden. */
export const atMoment = (overrides: Partial<MomentInput> = {}): Moment =>
  momentAt({ worldBeat: 12, localBeat: 5, wall: NOW, ...overrides })

/** A mind on the fixed clock, with any option overridden. */
export const testMemory = (options: MemoryOptions = {}): Memory => makeMemory({ now: () => NOW, ...options })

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

/**
 * A complete rest call. Every tick must carry a journal, a note to the future
 * self and a focus, so a test passes only what it is actually about - and an
 * explicit `undefined` is how a test asks for a field to be missing.
 */
export const rest = (input: Partial<RestInput> = {}, id = "rest-1"): ToolCall => ({
  id,
  name: "rest",
  input: { journal: "I lived a tick.", note: "Keep the thread.", focus: "living", ...input },
})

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
