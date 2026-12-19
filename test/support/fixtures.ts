import { Effect } from "effect"
import type { App, ToolContext } from "../../src/computer/app"
import { makeComputer, type Computer, type ComputerError } from "../../src/computer/computer"
import type { Inbox } from "../../src/brain/inbox"

/** The moment most tests live at: one fixed noon, so nothing depends on the wall clock. */
export const NOW = new Date("2026-12-19T12:00:00.000Z")
export const DAY = "2026-12-19"
export const AT = { beat: 5, worldBeat: 12, day: DAY, wall: NOW.toISOString() } satisfies ToolContext["at"]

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
