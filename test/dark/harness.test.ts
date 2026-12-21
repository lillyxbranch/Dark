import { expect, test } from "bun:test"
import { Effect, Exit, Scope } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { enqueueOperatorNotes, BREATH_STATE_KEY, startLife } from "../../src/dark/boot/life"
import { SLEEP_BODY_KEY, SLEEP_PRESSURE_KEY } from "../../src/dark/boot/sleep"
import { encodeSleepPressure } from "../../src/vigil/mind/sleep/pressure"
import { defaultBreathConfig } from "../../src/vigil/mind/rhythm/breathing"
import type { VigilEvent } from "../../src/dark/logging/event"
import { makeEventLog } from "../../src/dark/logging/event-log"
import { makeMemory } from "../../src/vigil/mind/memory/store/memory"
import { localDayName } from "../../src/vigil/mind/rhythm/moment"
import type { Savant } from "../../src/providers/subq/savant"
import { NOW } from "../support/fixtures"
import { reportingUsage, scriptedModel } from "../support/ports"
import { memorySink } from "../support/sinks"

test("operator notes become durable inbox inputs, not a conversation", () => {
  const memory = makeMemory()

  expect(enqueueOperatorNotes(memory, ["the lamp arrived", "water the plant"])).toBe(2)
  expect(memory.pendingInbox().map((entry) => ({ item: entry.item, source: entry.source }))).toEqual([
    { item: "the lamp arrived", source: "operator" },
    { item: "water the plant", source: "operator" },
  ])
  // No notes, nothing queued.
  expect(enqueueOperatorNotes(memory, [])).toBe(0)
  expect(memory.pendingInbox()).toHaveLength(2)
})

test(
  "starts a room's life: boots, wakes, lives one tick, schedules sleep and shuts down",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-harness-"))
    const model = scriptedModel({ text: "I woke up and noticed the lamp arrived. I want to know my room." })
    const reporting = reportingUsage(model, { input: 120, output: 30, reasoning: 12 })
    const savant: Savant = {
      ...reporting,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "I woke up and noticed the lamp arrived.",
            linger: "Explore the room next.",
            openLoops: { add: [{ title: "know my room", summary: "explore" }], complete: [], abandon: [] },
            focus: "know my room",
          }),
        ),
    }

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            notes: ["the lamp arrived"],
            model: savant,
            decide: () => Effect.succeed([]),
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 60_000
          while (!jsonl.text().includes('"type":"vigil.tick"')) {
            if (Date.now() > deadline) throw new Error(`the room never lived:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    const events = jsonl.lines().map((line) => JSON.parse(line) as VigilEvent)
    const types = events.map((event) => event.type)
    for (const type of ["vigil.boot", "vigil.identity", "vigil.bootstrap", "vigil.woke", "vigil.ready", "vigil.tick"]) {
      expect(types.filter((seen) => seen === type)).toHaveLength(1)
    }
    // Closing the scope ran the finalizers: the room said goodbye.
    expect(types).toContain("vigil.shutdown")

    // Every event of the boot carries the same envelope: which room, which
    // tick, which boot, and one trace tying the whole life together.
    const envelopes = events.map((event) => event.envelope)
    expect(envelopes.every((envelope) => envelope !== undefined)).toBe(true)
    for (const envelope of envelopes) {
      expect(envelope?.room).toBe("room-test")
      expect(envelope?.boot).toBe(1)
      expect(envelope?.tick).toBeGreaterThanOrEqual(1)
    }
    expect(typeof envelopes[0]?.traceId).toBe("string")
    expect(envelopes[0]?.traceId?.length).toBeGreaterThan(0)
    expect(new Set(envelopes.map((envelope) => envelope?.traceId)).size).toBe(1)

    // The tick's body: its beat, how long it took, and what the model reasoned.
    const tickEvent = events.find((event) => event.type === "vigil.tick")
    expect(tickEvent?.data.beat).toBe(1)
    expect(typeof tickEvent?.data.durationMs).toBe("number")
    expect(tickEvent?.data.reasoningTokens).toBe(12)

    // The operator's note was lived as an input, and the first beat of a life
    // asks the model for high reasoning while it invents its own goals.
    expect(model.turns[0]?.prompt).toContain("the lamp arrived")
    expect(model.turns[0]?.reasoningEffort).toBe("high")

    // The tick lived: one episode, the focus persisted, the breath saved.
    expect(memory.unconsolidatedDays()).toHaveLength(1)
    expect(memory.openLoops().map((thread) => thread.title)).toEqual(["know my room"])
    expect(memory.readState("breath")).not.toBeNull()

    // Sleep is the body's now: its pressure was felt and kept, no cron fired.
    expect(memory.readState("sleep.pressure")).not.toBeNull()
  },
  { timeout: 120_000 },
)

test(
  "a body at full pressure sleeps instead of thinking: the inbox waits and the night runs",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-harness-"))
    const model = scriptedModel({ text: "I should not be asked to think." })
    const savant: Savant = {
      ...model,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "I should not be asked to think.",
            linger: null,
            openLoops: { add: [], complete: [], abandon: [] },
            focus: null,
          }),
        ),
    }
    // A body that has been awake far too long: the next beat is forced sleep.
    memory.writeState(SLEEP_PRESSURE_KEY, encodeSleepPressure({ wake: 1, effort: 0, backlog: 0 }))

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            notes: ["the lamp arrived"],
            model: savant,
            decide: () => Effect.succeed([]),
            breath: { baseMs: 1, floorMs: 1, ceilingMs: 1 },
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 60_000
          while (!jsonl.text().includes('"type":"vigil.sleep.fell"')) {
            if (Date.now() > deadline) throw new Error(`the room never slept:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    // The beat was the night's: no waking turn was asked of the mind.
    expect(jsonl.text()).not.toContain('"type":"vigil.tick"')
    expect(model.turns).toHaveLength(0)
    // The inbox was held, not consumed: it waits for waking.
    expect(memory.pendingInbox().map((entry) => entry.item)).toEqual(["the lamp arrived"])
    // The body's state was kept, and the night spent none of the waking breath.
    expect(memory.readState(SLEEP_BODY_KEY)).not.toBeNull()
    const breath = JSON.parse(memory.readState(BREATH_STATE_KEY) ?? "{}") as { spent?: number }
    expect(breath.spent ?? 0).toBe(0)
  },
  { timeout: 120_000 },
)

test(
  "staying awake past what the light allows slows the breath",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-harness-"))
    const model = scriptedModel({ text: "I keep my eyes open." })
    const savant: Savant = {
      ...model,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "I keep my eyes open.",
            linger: null,
            openLoops: { add: [], complete: [], abandon: [] },
            focus: null,
          }),
        ),
    }
    // Well past the upper threshold, but short of the floor that forces sleep.
    memory.writeState(SLEEP_PRESSURE_KEY, encodeSleepPressure({ wake: 0.9, effort: 0, backlog: 0 }))

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            model: savant,
            decide: () => Effect.succeed([]),
            breath: { baseMs: 1, floorMs: 1, ceilingMs: 60_000 },
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 60_000
          while (!jsonl.text().includes('"type":"vigil.tick"')) {
            if (Date.now() > deadline) throw new Error(`the room never lived:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    // The strain sets the slowest pace, whatever Snap would have chosen.
    const breath = JSON.parse(memory.readState(BREATH_STATE_KEY) ?? "{}") as { intervalMs?: number }
    expect(breath.intervalMs).toBe(defaultBreathConfig.paceMs.quiet)
  },
  { timeout: 120_000 },
)

test(
  "a depleted breath is felt in the turn, not only logged after it",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-harness-"))
    const model = scriptedModel({ text: "I am running on fumes." })
    const savant: Savant = {
      ...model,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "I am running on fumes.",
            linger: null,
            openLoops: { add: [], complete: [], abandon: [] },
            focus: null,
          }),
        ),
    }
    // The day's budget is already gone before the first turn: nothing left to breathe.
    // The room's day is anchored on the wall clock it boots against.
    memory.writeState(
      BREATH_STATE_KEY,
      JSON.stringify({ intervalMs: 20_000, idleBeats: 0, day: localDayName(new Date(), 0), spent: 1_000 }),
    )

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            model: savant,
            decide: () => Effect.succeed([]),
            breath: { dailyBudget: 1_000, costPerTick: 1_000 },
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 60_000
          while (!jsonl.text().includes('"type":"vigil.tick"')) {
            if (Date.now() > deadline) throw new Error(`the room never lived:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    expect(model.turns[0]?.prompt).toContain("energy feels burning")
  },
  { timeout: 120_000 },
)

test(
  "the opt-in hard stop ends the room's life once the day's budget is spent",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-harness-"))
    const model = scriptedModel({ text: "One last thought." })
    const savant: Savant = {
      ...model,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "One last thought.",
            linger: null,
            openLoops: { add: [], complete: [], abandon: [] },
            focus: null,
          }),
        ),
    }
    let stopped = false

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            model: savant,
            decide: () => Effect.succeed([]),
            // One beat's nominal cost is the whole day: the hard stop ends it.
            breath: { dailyBudget: 1, costPerTick: 1, hardStop: true },
            onStopped: Effect.sync(() => {
              stopped = true
            }),
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 60_000
          while (!stopped) {
            if (Date.now() > deadline) throw new Error(`the room never stopped:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          // Exactly one tick was lived: the stop came before another beat.
          expect((jsonl.text().match(/"type":"vigil.tick"/g) ?? []).length).toBe(1)
          expect(jsonl.text()).toContain('"type":"vigil.budget.stop"')
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    expect(stopped).toBe(true)
  },
  { timeout: 120_000 },
)

test(
  "a restart's lost time is announced on the first tick and not repeated on the next",
  async () => {
    const jsonl = memorySink()
    const log = makeEventLog({ jsonl, tail: memorySink() })
    const memory = makeMemory({ now: () => NOW })
    const world = mkdtempSync(join(tmpdir(), "dark-harness-"))
    const model = scriptedModel({ text: "I am back." })
    const savant: Savant = {
      ...model,
      generate: () =>
        Effect.succeed(
          JSON.stringify({
            episode: "I am back.",
            linger: null,
            openLoops: { add: [], complete: [], abandon: [] },
            focus: null,
          }),
        ),
    }
    // Ten minutes down: ten world beats passed unlived, none announced yet.
    memory.saveLife({
      bornAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      worldBeats: 100,
      livedTicks: 90,
      boots: 1,
      lastSeenAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    })

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          yield* startLife({
            log,
            memory,
            roomId: "room-test",
            worldDir: world,
            model: savant,
            decide: () => Effect.succeed([]),
            // The floor, so the second beat comes right after the first.
            breath: { baseMs: 1, floorMs: 1, ceilingMs: 1 },
          }).pipe(Scope.provide(scope))

          const deadline = Date.now() + 60_000
          const lived = () => (jsonl.text().match(/"type":"vigil.tick"/g) ?? []).length
          while (lived() < 2) {
            if (Date.now() > deadline) throw new Error(`the room never lived twice:\n${jsonl.text()}`)
            yield* Effect.sleep("10 millis")
          }
          yield* Scope.close(scope, Exit.void)
        }),
      )
    } finally {
      rmSync(world, { recursive: true, force: true })
    }

    // The gap is news once: spoken on the first beat back, quiet on the next.
    expect(model.turns[0]?.prompt).toContain("Some time passed while I was out.")
    expect(model.turns[1]?.prompt).not.toContain("Some time passed while I was out.")
  },
  { timeout: 120_000 },
)
