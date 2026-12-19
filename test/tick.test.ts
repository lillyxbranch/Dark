import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { momentAt } from "../src/brain/moment"
import { TickError, type Model, type TickPorts, type ToolCall } from "../src/brain/ports"
import { runTick } from "../src/brain/tick"
import { makeMemory } from "../src/memory/memory"
import { fixedClock, fixedWorld, scriptedModel } from "./support/ports"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const DAY = "2026-12-19"
const moment = momentAt({ worldBeat: 12, localBeat: 5, wall: NOW })

const memory = () => makeMemory({ now: () => NOW })

const ports = (model: Model, mem = memory()): TickPorts => ({
  model,
  memory: mem,
  world: fixedWorld(moment),
  clock: fixedClock(NOW),
})

const rest = (input: unknown, id = "call-1"): ToolCall => ({ id, name: "rest", input })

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
            calls: [rest({ journal: "I found the lamp.", importance: 7, valence: 0.5 })],
          }),
          mem,
        ),
      ),
    )

    expect(outcome.episode?.summary).toBe("I found the lamp.")
    expect(outcome.episode?.importance).toBe(7)
    expect(outcome.episode?.valence).toBe(0.5)
    expect(outcome.toolCalls).toBe(1)
    expect(episodes(mem)).toBe(1)
  })

  test("a quiet tick - rest without a journal - writes no episode", async () => {
    const mem = memory()
    const outcome = await Effect.runPromise(
      runTick({}, ports(scriptedModel({ calls: [rest({ focus: "the lamp" })] }), mem)),
    )

    expect(outcome.episode).toBeNull()
    expect(mem.dayPage(DAY)).toBeNull()
  })

  test("a turn that ends without rest cannot complete the tick", async () => {
    const error = await Effect.runPromise(fail()(scriptedModel({ text: "I think I am done." })))

    expect(error).toBeInstanceOf(TickError)
    expect(error.reason).toBe("no-rest")
  })

  test("the turn is capped: the eleventh tool call fails the tick", async () => {
    const mem = memory()
    const calls = Array.from({ length: 11 }, (_, index) => rest({ journal: `journal ${index}` }, `call-${index}`))
    const error = await Effect.runPromise(fail(mem)(scriptedModel({ calls })))

    expect(error.reason).toBe("budget")
    // A failed tick persists nothing, even though an early rest was accepted.
    expect(episodes(mem)).toBe(0)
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
    const slow: Model = { turn: () => Effect.sleep("20 minutes") }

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

    await Effect.runPromise(runTick({ inbox: ["a knock"] }, ports(model, mem)))

    const turn = model.turns[0]
    expect(turn?.context).toContain("watch the door")
    expect(turn?.context).toContain("a knock")
    expect(turn?.tools.specs.map((spec) => spec.name)).toEqual(["rest"])
    expect(turn?.prompt).toContain("You wake.")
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

    await Effect.runPromise(runTick({ inbox: ["first", "second", "third"] }, ports(model)))

    const context = model.turns[0]?.context ?? ""
    expect(context.indexOf("first")).toBeGreaterThanOrEqual(0)
    expect(context.indexOf("first")).toBeLessThan(context.indexOf("second"))
    expect(context.indexOf("second")).toBeLessThan(context.indexOf("third"))
  })
})
