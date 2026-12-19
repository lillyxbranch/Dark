import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Ref } from "effect"
import { toolJsonSchema, type App, type CallRecord, type ToolContext } from "../src/computer/app"
import { makeCalculatorApp } from "../src/computer/apps/calculator"
import { makeComputer } from "../src/computer/computer"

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

describe("computer: my hands, discovered", () => {
  test("before it is on, the only interface is the power toggle", () => {
    const { computer } = make()
    expect(names(computer)).toEqual(["computer.power"])
    expect(computer.prompt(at)).toContain("It is off")
  })

  test("powering on reveals the apps and registers their tools", async () => {
    const { computer } = make()
    const result = await invoke(computer, "computer.power", { on: true })

    expect(result.isError).toBeUndefined()
    const registered = names(computer)
    expect(registered).toContain("calculator.compute")
    expect(registered).toContain("notes.list")
    expect(registered).toContain("computer.access")
    expect(registered).toContain("computer.notifications")
    expect(computer.prompt(at)).toContain("It is on")
    expect(computer.prompt(at)).toContain("calculator")
    expect(computer.prompt(at)).toContain("notes")
  })

  test("powering off takes the apps away but not the knowledge of them", async () => {
    const { computer } = make()
    await invoke(computer, "computer.power", { on: true })
    await invoke(computer, "computer.power", { on: false })

    expect(names(computer)).toEqual(["computer.power"])
    expect(computer.discovered()).toEqual(["calculator", "notes"])

    await invoke(computer, "computer.power", { on: true })
    expect(names(computer)).toContain("calculator.compute")
  })

  test("access can be denied to myself: app calls are refused, the toggles still work", async () => {
    const { computer } = make()
    await invoke(computer, "computer.power", { on: true })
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

  test("every call is logged, refusals included", async () => {
    const { computer, calls } = make()
    await invoke(computer, "computer.power", { on: true })
    await invoke(computer, "calculator.compute", { expression: "2+2" })
    await invoke(computer, "computer.access", { on: false })
    await invoke(computer, "calculator.compute", { expression: "3+3" })

    expect(calls.map((record) => record.name)).toEqual([
      "computer.power",
      "calculator.compute",
      "computer.access",
      "calculator.compute",
    ])
    expect(calls[1]?.ok).toBe(true)
    expect(calls[3]?.ok).toBe(false)
  })

  test("a tool that was never discovered cannot be called", async () => {
    const { computer } = make()
    const error = await Effect.runPromise(Effect.flip(computer.invoke({ id: "c", name: "calculator.compute", input: {} }, context)))
    expect(error.reason).toBe("unknown-tool")
  })

  test("each app offers help on demand, generated from what it can do", async () => {
    const { computer } = make()
    await invoke(computer, "computer.power", { on: true })

    const help = await invoke(computer, "calculator.help")
    expect(help.content).toContain("calculator.compute")

    const computerHelp = await invoke(computer, "computer.help")
    expect(computerHelp.content).toContain("computer.power")
    expect(computerHelp.content).toContain("computer.access")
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
    await invoke(computer, "computer.power", { on: true })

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
})

describe("the tool surface as the host sees it", () => {
  test("fields become a JSON schema with required names and enums", () => {
    const schema = toolJsonSchema([
      { name: "text", type: "string", description: "what to say", required: true },
      { name: "kind", type: "string", description: "which sort", values: ["a", "b"] },
      { name: "tags", type: "string[]", description: "labels" },
    ])

    expect(schema).toEqual({
      type: "object",
      properties: {
        text: { type: "string", description: "what to say" },
        kind: { type: "string", enum: ["a", "b"], description: "which sort" },
        tags: { type: "array", items: { type: "string" }, description: "labels" },
      },
      required: ["text"],
      additionalProperties: false,
    })
  })
})
