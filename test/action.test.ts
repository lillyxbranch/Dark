import { afterEach, describe, expect, test } from "bun:test"
import { Deferred, Effect, Fiber, Ref } from "effect"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { momentAt } from "../src/brain/moment"
import { TickError, type Model, type TickPorts, type ToolCall } from "../src/brain/ports"
import { runTick } from "../src/brain/tick"
import type { App, CallRecord } from "../src/computer/app"
import { fileAmazonWorld, makeAmazonApp } from "../src/computer/apps/amazon"
import { makeCalculatorApp } from "../src/computer/apps/calculator"
import { makeChatApp } from "../src/computer/apps/chat"
import { inMemoryNotes, makeNotesApp } from "../src/computer/apps/notes"
import { makeComputer } from "../src/computer/computer"
import { makeLimits } from "../src/computer/limits"
import { inMemoryParts, registryBody } from "../src/computer/parts"
import { makeMemory } from "../src/memory/memory"
import { makeLoopbackBus, type LoopbackBus } from "../src/world/chat"
import { fixedClock, scriptedModel } from "./support/ports"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const moment = momentAt({ worldBeat: 12, localBeat: 5, wall: NOW })
const at = { beat: moment.localBeat, worldBeat: moment.worldBeat, day: moment.day, wall: moment.wall }
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface Room {
  readonly ports: TickPorts
  readonly calls: CallRecord[]
  readonly notes: ReturnType<typeof inMemoryNotes>
  readonly chat: LoopbackBus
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
  const chat = Effect.runSync(makeLoopbackBus())
  const limits = makeLimits({
    "amazon.request": { perDay: 3, cooldownBeats: 10, label: "orders" },
    "chat.send": { perDay: 10, label: "messages" },
  })
  const computer = makeComputer({
    apps: [
      makeCalculatorApp(),
      makeNotesApp({ store: notes }),
      makeChatApp({ bus: chat, from: "Vigil", limits }),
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

  return {
    ports: {
      model: scriptedModel(),
      memory: makeMemory({ now: () => NOW }),
      world: { moment: () => Effect.succeed(moment), computer },
      clock: fixedClock(NOW),
    },
    calls,
    notes,
    chat,
    ordersDir,
  }
}

const call = (name: string, input: unknown, id = name): ToolCall => ({ id, name, input })
const rest = (input: unknown = {}): ToolCall => call("rest", input, "rest-1")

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
      { calls: [rest({ journal: "I used my hands today." })] },
    )

    const outcome = await Effect.runPromise(runTick({}, { ...lived.ports, model }))

    expect(outcome.toolCalls).toBe(10)
    expect(outcome.episode?.summary).toBe("I used my hands today.")
    expect(lived.notes.get("lamp")).toBe("the lamp hums")
    expect(lived.chat.said().map((message) => message.text)).toEqual(["hello from room-07"])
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

  test("the turn starts with only rest and the power toggle", async () => {
    const lived = room()
    const model = scriptedModel({ calls: [rest()] })

    await Effect.runPromise(runTick({}, { ...lived.ports, model }))

    const turn = model.turns[0]
    expect(turn?.tools.specs.map((spec) => spec.name)).toEqual(["rest", "goals", "computer.power"])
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
      { calls: [rest()] },
    )
    await Effect.runPromise(runTick({}, { ...lived.ports, model: first }))

    const second = scriptedModel({ calls: [rest()] })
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
          model: scriptedModel({ calls: [call("computer.power", { on: true })] }, ...opens, { calls: [rest()] }),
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
