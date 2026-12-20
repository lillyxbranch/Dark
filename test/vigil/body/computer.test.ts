import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Ref } from "effect"
import { toolJsonSchema, type App, type CallRecord, type ToolContext } from "../../../src/vigil/body/computer/app"
import { makeCalculatorApp } from "../../../src/vigil/body/computer/apps/calculator"
import { availabilityOf, makeComputer } from "../../../src/vigil/body/computer/computer"

const at = { beat: 1, worldBeat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" }
const context: ToolContext = { at }

const notesApp = (): App => ({
  name: "notes",
  summary: "what I keep",
  tools: [{ name: "notes.list", description: "List notes.", handler: () => Effect.succeed({ content: "no notes" }) }],
})

const make = (apps: readonly App[] = [makeCalculatorApp(), notesApp()]) => {
  const calls: CallRecord[] = []
  const computer = makeComputer({ apps, onCall: (record) => calls.push(record) })
  return { computer, calls }
}

const names = (computer: ReturnType<typeof make>["computer"]): string[] => computer.tools().map((tool) => tool.name)

const invoke = (computer: ReturnType<typeof make>["computer"], name: string, input: unknown = {}, ctx = context) =>
  Effect.runPromise(computer.invoke({ id: "call-1", name, input }, ctx))

/** Power the machine on and open every named app, as a living turn would. */
const wakeUp = async (
  computer: ReturnType<typeof make>["computer"],
  apps: readonly string[],
): Promise<void> => {
  await invoke(computer, "computer.power", { on: true })
  for (const app of apps) await invoke(computer, "computer.open", { app })
}

describe("computer: my hands, discovered", () => {
  test("before it is on, the only interface is the power toggle", () => {
    const { computer } = make()
    expect(names(computer)).toEqual(["computer.power"])
    expect(computer.prompt(at)).toContain("It is off")
  })

  test("powering on wakes the machine but opens no app: discovery is one at a time", async () => {
    const { computer } = make()
    const result = await invoke(computer, "computer.power", { on: true })

    expect(result.isError).toBeUndefined()
    const registered = names(computer)
    expect(registered).toEqual(["computer.power", "computer.access", "computer.notifications", "computer.open", "computer.help"])
    expect(registered).not.toContain("calculator.compute")
    expect(computer.prompt(at)).toContain("It is on")
  })

  test("four apps installed and none opened: no names in the prompt, no list on power-on", async () => {
    const four: App[] = ["calculator", "notes", "chat", "amazon"].map((name) => ({
      name,
      summary: `the ${name} app`,
      tools: [],
    }))
    const { computer } = make(four)

    const woke = await invoke(computer, "computer.power", { on: true })
    expect(woke.isError).toBeUndefined()
    const prompt = computer.prompt(at)
    for (const app of four) {
      expect(woke.content).not.toContain(app.name)
      expect(prompt).not.toContain(app.name)
    }
    expect(prompt).toContain("Nothing is on the screen")

    await invoke(computer, "computer.open", { app: "notes" })
    expect(computer.prompt(at)).toContain("notes")
    for (const hidden of ["calculator", "chat", "amazon"]) {
      expect(computer.prompt(at)).not.toContain(hidden)
    }
  })

  test("opening one app discovers just that app and registers its tools", async () => {
    const { computer } = make()
    await invoke(computer, "computer.power", { on: true })

    const opened = await invoke(computer, "computer.open", { app: "calculator" })

    expect(opened.isError).toBeUndefined()
    expect(names(computer)).toContain("calculator.compute")
    expect(names(computer)).not.toContain("notes.list")
    expect(computer.discovered()).toEqual(["calculator"])
    expect(computer.prompt(at)).toContain("calculator")
    expect(computer.prompt(at)).not.toContain("notes")

    await invoke(computer, "computer.open", { app: "notes" })
    expect(computer.discovered()).toEqual(["calculator", "notes"])
    expect(names(computer)).toContain("notes.list")
  })

  test("help names only the apps I have opened", async () => {
    const { computer } = make()
    await invoke(computer, "computer.power", { on: true })

    const before = await invoke(computer, "computer.help")
    expect(before.content).not.toContain("calculator")
    expect(before.content).not.toContain("notes")

    await invoke(computer, "computer.open", { app: "notes" })
    const after = await invoke(computer, "computer.help")
    expect(after.content).toContain("notes")
    expect(after.content).not.toContain("calculator")
  })

  test("an app is discovered only while the computer is on, and only if it exists", async () => {
    const { computer } = make()
    // While off, the open tool does not exist at all: only power is reachable.
    const whileOff = await Effect.runPromise(
      Effect.flip(computer.invoke({ id: "open-off", name: "computer.open", input: { app: "chat" } }, context)),
    )
    expect(whileOff.reason).toBe("unknown-tool")
    expect(computer.discovered()).toEqual([])

    await invoke(computer, "computer.power", { on: true })
    const unknown = await invoke(computer, "computer.open", { app: "chat" })
    expect(unknown.isError).toBe(true)
    expect(unknown.content).toContain("chat")
    expect(computer.discovered()).toEqual([])
  })

  test("powering off takes the apps away but not the knowledge of them", async () => {
    const { computer } = make()
    await wakeUp(computer, ["calculator", "notes"])
    await invoke(computer, "computer.power", { on: false })

    expect(names(computer)).toEqual(["computer.power"])
    expect(computer.discovered()).toEqual(["calculator", "notes"])

    await invoke(computer, "computer.power", { on: true })
    expect(names(computer)).toContain("calculator.compute")
    expect(names(computer)).toContain("notes.list")
  })

  test("access can be denied to myself: app calls are refused, the toggles still work", async () => {
    const { computer } = make()
    await wakeUp(computer, ["calculator"])
    await invoke(computer, "computer.access", { on: false })

    const refused = await invoke(computer, "calculator.compute", { expression: "1+1" })
    expect(refused.isError).toBe(true)
    expect((await invoke(computer, "computer.power", { on: true })).isError).toBe(true) // already on, but handled

    await invoke(computer, "computer.access", { on: true })
    expect((await invoke(computer, "calculator.compute", { expression: "1+1" })).isError).toBeUndefined()
  })

  test("notifications are off by default and mine to toggle", async () => {
    const { computer } = make()
    await invoke(computer, "computer.power", { on: true })
    expect(computer.notifications()).toBe(false)
    expect(computer.prompt(at)).toContain("Notifications are off")

    await invoke(computer, "computer.notifications", { on: true })
    expect(computer.notifications()).toBe(true)
    expect(computer.prompt(at)).toContain("Notifications are on")
  })

  test("the availability port answers from power, discovery and notifications", async () => {
    const { computer } = make()
    const availability = availabilityOf(computer)

    expect(await Effect.runPromise(availability.appAvailable("calculator"))).toBe(false)
    await wakeUp(computer, ["calculator"])
    expect(await Effect.runPromise(availability.appAvailable("calculator"))).toBe(true)
    expect(await Effect.runPromise(availability.appAvailable("notes"))).toBe(false)
    expect(await Effect.runPromise(availability.notificationsEnabled())).toBe(false)

    await invoke(computer, "computer.notifications", { on: true })
    expect(await Effect.runPromise(availability.notificationsEnabled())).toBe(true)
  })

  test("every call is logged, refusals included", async () => {
    const { computer, calls } = make()
    await wakeUp(computer, ["calculator"])
    await invoke(computer, "calculator.compute", { expression: "2+2" })
    await invoke(computer, "computer.access", { on: false })
    await invoke(computer, "calculator.compute", { expression: "3+3" })

    expect(calls.map((record) => record.name)).toEqual([
      "computer.power",
      "computer.open",
      "calculator.compute",
      "computer.access",
      "calculator.compute",
    ])
    expect(calls[2]?.ok).toBe(true)
    expect(calls[4]?.ok).toBe(false)
  })

  test("a tool that was never discovered cannot be called", async () => {
    const { computer } = make()
    const error = await Effect.runPromise(Effect.flip(computer.invoke({ id: "c", name: "calculator.compute", input: {} }, context)))
    expect(error.reason).toBe("unknown-tool")
  })

  test("each app offers help on demand, generated from what it can do", async () => {
    const { computer } = make()
    await wakeUp(computer, ["calculator"])

    const help = await invoke(computer, "calculator.help")
    expect(help.content).toContain("calculator.compute")

    const computerHelp = await invoke(computer, "computer.help")
    expect(computerHelp.content).toContain("computer.power")
    expect(computerHelp.content).toContain("computer.open")
    expect(computerHelp.content).toContain("computer.access")
  })

  test("a part's app is opened like any other, and detached when the part leaves", async () => {
    const { computer } = make([])
    const partApp: App = {
      name: "weather_eye",
      summary: "a part of me: weather_eye",
      tools: [{ name: "weather_eye.look", description: "Look outside.", handler: () => Effect.succeed({ content: "clear" }) }],
    }
    computer.attach(partApp)
    await invoke(computer, "computer.power", { on: true })

    expect(names(computer)).not.toContain("weather_eye.look")
    await invoke(computer, "computer.open", { app: "weather_eye" })
    expect(names(computer)).toContain("weather_eye.look")

    computer.detach("weather_eye")
    expect(names(computer)).not.toContain("weather_eye.look")
    expect(computer.discovered()).not.toContain("weather_eye")
  })

  test("cancelling a call stops it in flight", async () => {
    const started = Deferred.makeUnsafe<void>()
    const stopped = Ref.makeUnsafe(false)
    const slow: App = {
      name: "notes",
      summary: "slow",
      tools: [
        {
          name: "notes.slow",
          description: "Takes forever.",
          handler: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Effect.never
            }).pipe(
              Effect.onInterrupt(() => Ref.set(stopped, true)),
              Effect.as({ content: "never" }),
            ),
        },
      ],
    }
    const { computer } = make([slow])
    await wakeUp(computer, ["notes"])

    const cancel = Deferred.makeUnsafe<void>()
    const fiber = Effect.runFork(
      computer.invoke({ id: "c", name: "notes.slow", input: {} }, { ...context, cancel: Deferred.await(cancel) }),
    )
    await Effect.runPromise(Deferred.await(started))
    await Effect.runPromise(Deferred.succeed(cancel, undefined))

    const error = await Effect.runPromise(Fiber.join(fiber).pipe(Effect.flip))
    expect(error.reason).toBe("cancelled")
    expect(await Effect.runPromise(Ref.get(stopped))).toBe(true)
  })

  test("restores power, access, notifications, and discovered apps from persisted state", async () => {
    let saved: unknown
    const notes: App = { name: "notes", summary: "my notes", tools: [] }
    const first = makeComputer({
      apps: [notes],
      onStateChange: (state) => {
        saved = state
      },
    })
    await invoke(first, "computer.power", { on: true })
    await invoke(first, "computer.open", { app: "notes" })
    await invoke(first, "computer.notifications", { on: true })

    const second = makeComputer({
      apps: [notes],
      initialState: saved as { powered: boolean; access: boolean; notifications: boolean; discovered: readonly string[] },
    })
    expect(second.power()).toBe(true)
    expect(second.notifications()).toBe(true)
    expect(second.discovered()).toEqual(["notes"])
  })
})

describe("the tool surface as the harness sees it", () => {
  test("fields become a strict JSON schema: all required, optional ones nullable, enums closed", () => {
    const schema = toolJsonSchema([
      { name: "text", type: "string", description: "what to say", required: true },
      { name: "kind", type: "string", description: "which sort", values: ["a", "b"] },
      { name: "tags", type: "string[]", description: "labels" },
    ])

    expect(schema).toEqual({
      type: "object",
      properties: {
        text: { type: "string", description: "what to say" },
        kind: { type: ["string", "null"], enum: ["a", "b", null], description: "which sort" },
        tags: { type: ["array", "null"], items: { type: "string" }, description: "labels" },
      },
      required: ["text", "kind", "tags"],
      additionalProperties: false,
    })
  })

  test("an object field is a strict object of its own, never an open one", () => {
    const schema = toolJsonSchema([
      {
        name: "draft",
        type: "object",
        description: "how it might be built",
        properties: [
          { name: "language", type: "string", description: "what it is written in", required: true },
          { name: "files", type: "string[]", description: "what it touches" },
        ],
      },
    ])

    expect(schema).toEqual({
      type: "object",
      properties: {
        draft: {
          type: ["object", "null"],
          properties: {
            language: { type: "string", description: "what it is written in" },
            files: { type: ["array", "null"], items: { type: "string" }, description: "what it touches" },
          },
          required: ["language", "files"],
          additionalProperties: false,
          description: "how it might be built",
        },
      },
      required: ["draft"],
      additionalProperties: false,
    })
  })
})
