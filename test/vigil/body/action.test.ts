import { afterEach, describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Ref } from "effect"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { momentAt } from "../../../src/vigil/mind/rhythm/moment"
import { TickError, type Model, type TickPorts, type ToolCall } from "../../../src/vigil/mind/tick/ports"
import { applyTickCommit, runTick } from "../../../src/vigil/mind/tick/tick"
import type { App, CallRecord } from "../../../src/vigil/body/computer/app"
import { fileAmazonWorld, makeAmazonApp } from "../../../src/vigil/body/computer/apps/amazon"
import { makeCalculatorApp } from "../../../src/vigil/body/computer/apps/calculator"
import { inMemoryChatLog, makeChatApp } from "../../../src/vigil/body/computer/apps/chat"
import { inMemoryNotes, makeNotesApp } from "../../../src/vigil/body/computer/apps/notes"
import { makeComputer } from "../../../src/vigil/body/computer/computer"
import { makeLimits } from "../../../src/vigil/body/computer/limits"
import { inMemoryParts, registryBody } from "../../../src/vigil/body/parts/loader"
import type { Memory } from "../../../src/vigil/mind/memory/store/memory"
import { makeChatHub, type Bus } from "../../../src/dark/services/chat/bus"
import { fixedClock, scriptedModel } from "../../support/ports"
import { NOW, atMoment, testMemory } from "../../support/fixtures"

const moment = atMoment()
const at = { beat: moment.localBeat, worldBeat: moment.worldBeat, day: moment.day, wall: moment.wall }
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Room {
  readonly ports: TickPorts
  readonly memory: Memory
  readonly calls: CallRecord[]
  readonly notes: ReturnType<typeof inMemoryNotes>
  readonly chat: Bus
  readonly chatLog: ReturnType<typeof inMemoryChatLog>
  readonly ordersDir: string
}

const room = (extraApps: readonly App[] = []): Room => {
  const root = mkdtempSync(join(tmpdir(), "dark-action-"))
  dirs.push(root)
  const ordersDir = join(root, "orders", "room-07")
  const inventoryDir = join(root, "inventory", "room-07")
  mkdirSync(ordersDir, { recursive: true })
  mkdirSync(inventoryDir, { recursive: true })

  const calls: CallRecord[] = []
  const notes = inMemoryNotes()
  const chat = Effect.runSync(
    Effect.gen(function* () {
      const hub = yield* makeChatHub()
      return yield* hub.join("Vigil")
    }),
  )
  const chatLog = inMemoryChatLog()
  const limits = makeLimits({
    "amazon.request": { perDay: 3, cooldownBeats: 10, label: "orders" },
    "chat.send": { perDay: 10, label: "messages" },
  })
  const computer = makeComputer({
    apps: [
      makeCalculatorApp(),
      makeNotesApp({ store: notes }),
      makeChatApp({ bus: chat, from: "Vigil", limits, log: chatLog }),
      makeAmazonApp({
        world: fileAmazonWorld({ ordersDir, inventoryDir }),
        room: "room-07",
        parts: registryBody(inMemoryParts()),
        limits,
        newOrderId: () => "ord_tick",
      }),
      ...extraApps,
    ],
    onCall: (record) => calls.push(record),
  })

  const memory = testMemory()
  return {
    ports: {
      model: scriptedModel(),
      memory,
      world: { moment: () => Effect.succeed(moment), computer },
      clock: fixedClock(NOW),
    },
    memory,
    calls,
    notes,
    chat,
    chatLog,
    ordersDir,
  }
}

const call = (name: string, input: unknown, id = name): ToolCall => ({ id, name, input })

describe("action: the computer as Vigil's hands inside a tick", () => {
  test("one tick powers the computer, computes, keeps a note, speaks and orders a part", async () => {
    const lived = room()
    const model = scriptedModel(
      { calls: [call("computer.power", { on: true })] },
      { calls: [call("computer.open", { app: "calculator" })] },
      { calls: [call("calculator.compute", { expression: "6 * 7" })] },
      { calls: [call("computer.open", { app: "notes" })] },
      { calls: [call("notes.write", { title: "lamp", text: "the lamp hums" })] },
      { calls: [call("computer.open", { app: "chat" })] },
      { calls: [call("chat.send", { text: "hello from room-07" })] },
      { calls: [call("computer.open", { app: "amazon" })] },
      { calls: [call("amazon.request", { kind: "sense", name: "weather_eye", purpose: "to see the sky" })] },
      { text: "I used my hands today." },
    )

    const outcome = await Effect.runPromise(runTick({}, { ...lived.ports, model }))

    expect(outcome.toolCalls).toBe(9)
    expect(applyTickCommit(lived.memory, outcome.commit).episode?.summary).toBe("I used my hands today.")
    expect(lived.notes.get("lamp")).toBe("the lamp hums")
    expect(lived.chatLog.recent().map((entry) => entry.text)).toEqual(["hello from room-07"])
    expect(lived.calls.map((record) => record.name)).toEqual([
      "computer.power",
      "computer.open",
      "calculator.compute",
      "computer.open",
      "notes.write",
      "computer.open",
      "chat.send",
      "computer.open",
      "amazon.request",
    ])
    expect(lived.calls.every((record) => record.ok)).toBe(true)
  })

  test("an app cannot be called before the computer is on", async () => {
    const lived = room()
    const model = scriptedModel({ calls: [call("calculator.compute", { expression: "1 + 1" })] })

    const error = await Effect.runPromise(Effect.flip(runTick({}, { ...lived.ports, model })))

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("unknown-tool")
  })

  test("the turn starts with only the power toggle", async () => {
    const lived = room()
    const model = scriptedModel({ text: "The room is quiet." })

    await Effect.runPromise(runTick({}, { ...lived.ports, model }))

    const turn = model.turns[0]
    expect(turn?.tools.specs.map((spec) => spec.name)).toEqual(["computer.power"])
    expect(turn?.context).toContain("## Your computer")
    expect(turn?.context).toContain("It is off")
  })

  test("the next moment carries the discovered apps and what is left of them", async () => {
    const lived = room()
    const first = scriptedModel(
      { calls: [call("computer.power", { on: true })] },
      { calls: [call("computer.open", { app: "calculator" })] },
      { calls: [call("computer.open", { app: "chat" })] },
      { calls: [call("computer.open", { app: "amazon" })] },
      { calls: [call("chat.send", { text: "one" })] },
      { text: "Opened chat." },
    )
    await Effect.runPromise(runTick({}, { ...lived.ports, model: first }))

    const second = scriptedModel({ text: "Still looking." })
    await Effect.runPromise(runTick({}, { ...lived.ports, model: second }))

    const context = second.turns[0]?.context ?? ""
    expect(context).toContain("It is on")
    expect(context).toContain("calculator")
    expect(context).toContain("amazon")
    expect(context).toContain("9 of 10 messages left")
    expect(context).toContain("3 of 3 orders left")
  })

  test("the room has no shell and no file system: every tool is an app or rest", async () => {
    const lived = room()
    const opens = ["calculator", "notes", "chat", "amazon"].map((app) => ({
      calls: [call("computer.open", { app })],
    }))
    await Effect.runPromise(
      runTick(
        {},
        {
          ...lived.ports,
          model: scriptedModel({ calls: [call("computer.power", { on: true })] }, ...opens, { text: "Done." }),
        },
      ),
    )

    const computer = lived.ports.world.computer
    if (computer === undefined) throw new Error("the room has no computer")
    const names = computer.tools().map((tool) => tool.name)
    expect(names.length).toBeGreaterThan(10)
    for (const name of names) {
      expect(name).toMatch(/^(calculator|notes|chat|amazon|computer)\./)
    }
    for (const forbidden of ["shell", "bash", "exec", "process", "read_file", "write_file", "fs"]) {
      expect(names.some((name) => name.includes(forbidden))).toBe(false)
    }
  })

  test("cancelling a call stops it in flight and the tick does not complete", async () => {
    const stopped = Ref.makeUnsafe(false)
    const slow: App = {
      name: "notes",
      summary: "slow",
      tools: [
        {
          name: "notes.slow",
          description: "Takes forever.",
          handler: () => Effect.never.pipe(Effect.onInterrupt(() => Ref.set(stopped, true))),
        },
      ],
    }
    const lived = room([slow])
    const cancel = Deferred.makeUnsafe<void>()
    const model = scriptedModel(
      { calls: [call("computer.power", { on: true })] },
      { calls: [call("computer.open", { app: "notes" })] },
      { calls: [{ ...call("notes.slow", {}), cancel: Deferred.await(cancel) }] },
    )

    const fiber = Effect.runFork(runTick({}, { ...lived.ports, model }))
    // Let power run, then cancel the slow call that follows it.
    await Effect.runPromise(Effect.sleep("10 millis"))
    await Effect.runPromise(Deferred.succeed(cancel, undefined))

    const error = await Effect.runPromise(Effect.flip(Fiber.join(fiber)))
    expect(error.reason).toBe("cancelled")
    expect(await Effect.runPromise(Ref.get(stopped))).toBe(true)
  })
})
