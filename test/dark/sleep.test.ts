import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  SLEEP_BODY_KEY,
  SLEEP_PRESSURE_KEY,
  SLEEP_QUEUE_KEY,
  WEEK,
  makeSleeper,
  type Sleeper,
} from "../../src/dark/boot/sleep"
import type { Memory } from "../../src/vigil/mind/memory/store/memory"
import { BEATS_PER_DAY } from "../../src/vigil/mind/rhythm/moment"
import {
  decodeSleepBody,
  decodeSleepPressure,
  encodeSleepBody,
  encodeSleepPressure,
  initialSleepBody,
  lowerThreshold,
  totalPressure,
  type SleepBody,
  type SleepPressure,
} from "../../src/vigil/mind/sleep/pressure"
import {
  decodeSleepQueue,
  encodeSleepQueue,
  planSleep,
  type SleepTask,
  type SleepTaskName,
} from "../../src/vigil/mind/sleep/schedule"
import { testMemory } from "../support/fixtures"

const TASK_NAMES: readonly SleepTaskName[] = [
  "day pages",
  "distillation",
  "deduplication",
  "linking",
  "reflection",
  "decay",
  "rehearsal",
  "housekeeping",
]

interface RigOptions {
  readonly localBeat?: number
  readonly missedBeats?: number
  readonly reserve?: number
  readonly costPerTask?: number
  readonly fails?: readonly SleepTaskName[]
  readonly pressure?: SleepPressure
  readonly body?: SleepBody
  readonly queue?: readonly SleepTask[]
}

interface Rig {
  readonly memory: Memory
  readonly ran: SleepTaskName[]
  readonly events: string[]
  readonly sleeper: Sleeper
}

const asleepAt = (overrides: Partial<SleepBody> = {}): SleepBody => ({
  ...initialSleepBody,
  asleepSince: 40,
  asleepBeats: 0,
  sleepDay: 0,
  ...overrides,
})

const rig = (options: RigOptions = {}): Effect.Effect<Rig> =>
  Effect.gen(function* () {
    const memory = testMemory()
    if (options.pressure !== undefined) memory.writeState(SLEEP_PRESSURE_KEY, encodeSleepPressure(options.pressure))
    if (options.body !== undefined) memory.writeState(SLEEP_BODY_KEY, encodeSleepBody(options.body))
    if (options.queue !== undefined) memory.writeState(SLEEP_QUEUE_KEY, encodeSleepQueue(options.queue))

    const ran: SleepTaskName[] = []
    const events: string[] = []
    const failing = new Set(options.fails ?? [])
    const jobs = Object.fromEntries(
      TASK_NAMES.map((name) => [
        name,
        failing.has(name)
          ? Effect.fail(`${name} would not settle`)
          : Effect.sync(() => {
              ran.push(name)
            }),
      ]),
    ) as unknown as Record<SleepTaskName, Effect.Effect<unknown, unknown>>

    const sleeper = yield* makeSleeper({
      memory,
      log: { emit: (event) => void events.push(event.type) },
      maintenance: { run: (job) => job.run },
      jobs,
      reserve: options.reserve ?? 10_000,
      costPerTask: options.costPerTask ?? 100,
      localBeat: options.localBeat ?? 40,
      ...(options.missedBeats === undefined ? {} : { missedBeats: options.missedBeats }),
    })
    return { memory, ran, events, sleeper }
  })

const readPressure = (memory: Memory): SleepPressure => decodeSleepPressure(memory.readState(SLEEP_PRESSURE_KEY))
const readBody = (memory: Memory): SleepBody => decodeSleepBody(memory.readState(SLEEP_BODY_KEY))
const readQueue = (memory: Memory): readonly SleepTask[] => decodeSleepQueue(memory.readState(SLEEP_QUEUE_KEY))

describe("sleep: the body decides when the room sleeps", () => {
  test("a waking beat is felt as sleepiness, and counts into the pressure", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { memory, sleeper } = yield* rig({ localBeat: 10 })
        const beat = yield* sleeper.begin(10)
        yield* sleeper.lived({ tokens: 500_000, toolCalls: 3 })
        return { beat, asleep: yield* sleeper.asleep, pressure: readPressure(memory) }
      }),
    )

    expect(result.beat.asleep).toBe(false)
    expect(result.beat.sleepiness).toBeGreaterThanOrEqual(0)
    expect(result.beat.sleepiness).toBeLessThanOrEqual(1)
    expect(result.beat.wakeEffort).toBe(0)
    expect(result.asleep).toBe(false)
    expect(result.pressure.wake).toBeGreaterThan(0)
    expect(result.pressure.effort).toBeGreaterThan(0)
  })

  test("full pressure forces sleep at any hour: one task per beat, then dawn wakes it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { memory, ran, events, sleeper } = yield* rig({
          localBeat: 40,
          pressure: { wake: 1, effort: 0, backlog: 0 },
        })

        const first = yield* sleeper.begin(40)
        expect(first.asleep).toBe(true)
        expect(yield* sleeper.asleep).toBe(true)
        // The beat that falls asleep already runs the night's first task.
        expect(ran).toEqual(["day pages"])
        expect(readBody(memory).asleepSince).toBe(40)

        // Every further sleeping beat runs exactly one more task.
        for (let beat = 41; beat < 47; beat++) {
          yield* sleeper.begin(beat)
          expect(ran).toHaveLength(beat - 40 + 1)
        }
        expect(ran).toEqual(planSleep({ weekDue: false }).map((entry) => entry.name))
        // The night's work is done; the queue is empty and stays empty.
        expect(readQueue(memory)).toEqual([])
        yield* sleeper.begin(47)
        expect(ran).toHaveLength(7)

        // Dawn is the day rollover: sleep lets go, even with pressure left.
        const dawn = yield* sleeper.begin(BEATS_PER_DAY)
        expect(dawn.asleep).toBe(false)
        expect(yield* sleeper.asleep).toBe(false)
        expect(events).toContain("vigil.sleep.fell")
        expect(events).toContain("vigil.sleep.woke")
        expect(totalPressure(readPressure(memory))).toBeGreaterThan(0)
      }),
    )
    expect(result).toBeUndefined()
  })

  test("sleep lets go at the lower threshold once the minimum night is past", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { sleeper } = yield* rig({
          localBeat: 42,
          pressure: { wake: 0.01, effort: 0, backlog: 0 },
          body: asleepAt({ asleepBeats: 5 }),
        })
        return yield* sleeper.begin(42)
      }),
    )

    expect(result.asleep).toBe(false)
  })

  test("a task that fails goes to the back with its count, and the night moves on", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { memory, events, sleeper } = yield* rig({
          localBeat: 41,
          pressure: { wake: 0.6, effort: 0, backlog: 0 },
          body: asleepAt({ asleepBeats: 1 }),
          queue: [
            { name: "day pages", attempts: 0 },
            { name: "decay", attempts: 0 },
          ],
          fails: ["day pages"],
        })
        yield* sleeper.begin(41)
        const afterFailure = readQueue(memory)
        yield* sleeper.begin(42)
        return { afterFailure, queue: readQueue(memory), events }
      }),
    )

    expect(result.afterFailure.map((entry) => [entry.name, entry.attempts])).toEqual([
      ["decay", 0],
      ["day pages", 1],
    ])
    expect(result.queue.map((entry) => entry.name)).toEqual(["day pages"])
    expect(result.events).toContain("vigil.sleep.task.failed")
  })

  test("consolidation has its own reserve: waking spend never touches it, and dawn refills it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { memory, ran, events, sleeper } = yield* rig({
          localBeat: 41,
          reserve: 250,
          costPerTask: 100,
          pressure: { wake: 0.6, effort: 0, backlog: 0 },
          body: asleepAt({ asleepBeats: 1 }),
          queue: [
            { name: "day pages", attempts: 0 },
            { name: "distillation", attempts: 0 },
            { name: "linking", attempts: 0 },
          ],
        })
        // Two tasks fit the reserve; the third does not run.
        yield* sleeper.begin(41)
        yield* sleeper.begin(42)
        yield* sleeper.begin(43)
        const spent = readBody(memory).reserveSpent
        // The waking turn spends the day's breath, not this reserve.
        yield* sleeper.begin(44)
        yield* sleeper.lived({ tokens: 900_000, toolCalls: 1 })
        const afterWaking = readBody(memory).reserveSpent
        // Dawn starts the reserve over with the new day.
        yield* sleeper.begin(BEATS_PER_DAY)
        const dawn = readBody(memory)
        return { ran, spent, afterWaking, dawn, events }
      }),
    )

    expect(result.ran).toEqual(["day pages", "distillation"])
    expect(result.spent).toBe(200)
    expect(result.afterWaking).toBe(200)
    expect(result.dawn.reserveDay).toBe(1)
    expect(result.dawn.reserveSpent).toBe(0)
    expect(result.events).toContain("vigil.sleep.reserve")
  })

  test("a week behind it, the night reflects once and remembers the day", async () => {
    const day = WEEK
    const localBeat = day * BEATS_PER_DAY + 40
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { memory, ran, sleeper } = yield* rig({
          localBeat,
          pressure: { wake: 1, effort: 0, backlog: 0 },
          body: initialSleepBody,
        })
        yield* sleeper.begin(localBeat)
        for (let beat = localBeat + 1; beat < localBeat + 10 && !ran.includes("reflection"); beat++) {
          yield* sleeper.begin(beat)
        }
        return { ran, body: readBody(memory) }
      }),
    )

    expect(result.ran).toContain("reflection")
    expect(result.body.reflectedDay).toBe(day)
  })

  test("a restart is rest, but the debt it was carrying is not skipped", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { memory } = yield* rig({
          localBeat: 0,
          missedBeats: BEATS_PER_DAY,
          pressure: { wake: 0.9, effort: 0.2, backlog: 0 },
        })
        return readPressure(memory)
      }),
    )

    expect(totalPressure(result)).toBeLessThan(0.9)
    expect(totalPressure(result)).toBeGreaterThanOrEqual(lowerThreshold(0) - 1e-9)
  })

  test("the night's work is remembered across a restart", async () => {
    const memory = testMemory()
    memory.writeState(SLEEP_QUEUE_KEY, encodeSleepQueue([{ name: "rehearsal", attempts: 1 }]))
    memory.writeState(SLEEP_BODY_KEY, encodeSleepBody(asleepAt({ asleepBeats: 3 })))
    memory.writeState(SLEEP_PRESSURE_KEY, encodeSleepPressure({ wake: 0.6, effort: 0, backlog: 0 }))

    const ran: SleepTaskName[] = []
    const jobs = Object.fromEntries(
      TASK_NAMES.map((name) => [name, Effect.sync(() => void ran.push(name))]),
    ) as unknown as Record<SleepTaskName, Effect.Effect<unknown, unknown>>
    const sleeper = await Effect.runPromise(
      makeSleeper({
        memory,
        log: { emit: () => {} },
        maintenance: { run: (job) => job.run },
        jobs,
        reserve: 10_000,
        costPerTask: 100,
        localBeat: 43,
      }),
    )

    await Effect.runPromise(sleeper.begin(43))
    expect(ran).toEqual(["rehearsal"])
    expect(readQueue(memory)).toEqual([])
  })
})
