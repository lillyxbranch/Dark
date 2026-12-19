import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Queue, Ref } from "effect"
import { TestClock } from "effect/testing"
import {
  type Breath,
  defaultBreathConfig,
  energyOf,
  firstBreath,
  restoreBreath,
} from "../src/brain/breathing"
import { heartbeat, type Wake } from "../src/brain/heartbeat"

const DAY = "2026-12-19"

const run = <A, E>(program: Effect.Effect<A, E>) =>
  Effect.runPromise(Effect.provide(program, TestClock.layer()))

/** One running heartbeat, with the seam's observable pieces held outside. */
interface Scene {
  readonly breath: Ref.Ref<Breath>
  readonly inbox: Queue.Queue<string>
  readonly wakes: Wake[]
  readonly saved: Breath[]
  readonly fiber: Fiber.Fiber<never, unknown>
}

const start = (
  options: {
    readonly initial?: Breath
    readonly tick?: (wake: Wake) => Effect.Effect<void, unknown>
    readonly onError?: (cause: unknown) => Effect.Effect<void>
    readonly cost?: number
    readonly config?: typeof defaultBreathConfig
  } = {},
): Effect.Effect<Scene> =>
  Effect.gen(function* () {
    const breath = yield* Ref.make(options.initial ?? firstBreath(DAY))
    const inbox = yield* Queue.unbounded<string>()
    const wakes: Wake[] = []
    const saved: Breath[] = []
    const fiber = yield* heartbeat({
      breath,
      inbox,
      day: Effect.succeed(DAY),
      ...(options.cost === undefined ? { cost: 0 } : { cost: options.cost }),
      ...(options.config === undefined ? {} : { config: options.config }),
      tick: options.tick ?? ((wake) => Effect.sync(() => void wakes.push(wake))),
      onError: options.onError ?? (() => Effect.void),
      onBreath: (next) => Effect.sync(() => void saved.push(next)),
    }).pipe(Effect.forkChild)
    return { breath, inbox, wakes, saved, fiber }
  })

describe("heartbeat: living on a breath", () => {
  test("wakes at once, then waits the breath's interval", async () => {
    const wakes = await run(
      Effect.gen(function* () {
        const scene = yield* start()
        yield* TestClock.adjust("2 minutes")
        yield* Fiber.interrupt(scene.fiber)
        return scene.wakes
      }),
    )

    // t=0 and t=60s; the next wait is already 90s, so nothing at t=120s.
    expect(wakes.map((wake) => wake.waitedMs)).toEqual([0, 60_000])
  })

  test("idling stretches the wait between beats", async () => {
    const { waits, intervalMs } = await run(
      Effect.gen(function* () {
        const scene = yield* start()
        yield* TestClock.adjust("10 minutes")
        yield* Fiber.interrupt(scene.fiber)
        return {
          waits: scene.wakes.map((wake) => wake.waitedMs),
          intervalMs: (yield* Ref.get(scene.breath)).intervalMs,
        }
      }),
    )

    const gaps = waits.slice(1)
    for (let index = 1; index < gaps.length; index++) expect(gaps[index]).toBeGreaterThan(gaps[index - 1]!)
    expect(intervalMs).toBe(defaultBreathConfig.ceilingMs)
  })

  test("input cuts the wait short, reaches the next tick, and resets to the floor", async () => {
    const { wakes, intervalAfterInput } = await run(
      Effect.gen(function* () {
        const scene = yield* start()
        yield* TestClock.adjust("10 seconds")
        yield* Queue.offer(scene.inbox, "a knock")
        yield* Effect.yieldNow
        const intervalAfterInput = (yield* Ref.get(scene.breath)).intervalMs
        yield* TestClock.adjust("5 seconds")
        yield* Fiber.interrupt(scene.fiber)
        return { wakes: scene.wakes, intervalAfterInput }
      }),
    )

    expect(wakes[1]?.waitedMs).toBe(10_000)
    expect(wakes[1]?.input).toEqual(["a knock"])
    expect(intervalAfterInput).toBe(defaultBreathConfig.floorMs)
    // The wait after input starts from the floor, not from where idling was.
    expect(wakes[2]?.waitedMs).toBe(defaultBreathConfig.floorMs)
  })

  test("every pending input is drained into one tick", async () => {
    const wakes = await run(
      Effect.gen(function* () {
        const scene = yield* start()
        // Let the first beat run and the wait begin, so the input wakes it.
        yield* TestClock.adjust("1 second")
        yield* Queue.offerAll(scene.inbox, ["a knock", "a voice"])
        yield* Effect.yieldNow
        yield* Fiber.interrupt(scene.fiber)
        return scene.wakes
      }),
    )

    expect(wakes[1]?.input).toEqual(["a knock", "a voice"])
  })

  test("a failed tick never kills the loop", async () => {
    const result = await run(
      Effect.gen(function* () {
        const ticks = yield* Ref.make(0)
        const failures = yield* Ref.make(0)
        const scene = yield* start({
          tick: () =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(ticks, (made) => made + 1)
              if (count === 2) return yield* Effect.fail("the second tick broke")
            }),
          onError: () => Ref.update(failures, (count) => count + 1),
        })
        yield* TestClock.adjust("2 minutes")
        yield* Fiber.interrupt(scene.fiber)
        return { ticks: yield* Ref.get(ticks), failures: yield* Ref.get(failures) }
      }),
    )

    expect(result).toEqual({ ticks: 2, failures: 1 })
  })

  test("a spent budget slows the heartbeat", async () => {
    const config = { ...defaultBreathConfig, dailyBudget: 10_000 }
    const result = await run(
      Effect.gen(function* () {
        const scene = yield* start({ cost: 5_000, config })
        // One beat spent half the budget: the next wait is twice the base - 120s.
        yield* TestClock.adjust("119 seconds")
        const beforeDue = scene.wakes.length
        yield* TestClock.adjust("1 second")
        const atDue = scene.wakes.length
        yield* Fiber.interrupt(scene.fiber)
        return { beforeDue, atDue, energy: energyOf(yield* Ref.get(scene.breath), config) }
      }),
    )

    expect(result.beforeDue).toBe(1)
    expect(result.atDue).toBe(2)
    // The second beat spent the rest: the budget is exhausted.
    expect(result.energy).toBe(0)
  })

  test("every change of breath is handed back, so it can be saved", async () => {
    const result = await run(
      Effect.gen(function* () {
        const scene = yield* start({ cost: 1_000 })
        yield* TestClock.adjust("1 minute")
        yield* Fiber.interrupt(scene.fiber)
        return { saved: scene.saved, current: yield* Ref.get(scene.breath) }
      }),
    )

    expect(result.saved.length).toBeGreaterThan(0)
    expect(result.saved.at(-1)).toEqual(result.current)
  })

  test("a restarted heartbeat resumes the saved breath instead of rushing", async () => {
    const waits = await run(
      Effect.gen(function* () {
        const saved = restoreBreath(
          { intervalMs: defaultBreathConfig.ceilingMs, idleBeats: 4, day: DAY, spent: 0 },
          DAY,
        )
        const scene = yield* start({ initial: saved })
        yield* TestClock.adjust("1 minute")
        const early = scene.wakes.length
        yield* TestClock.adjust("4 minutes")
        const late = scene.wakes.length
        yield* Fiber.interrupt(scene.fiber)
        return { early, late, waitedMs: scene.wakes[1]?.waitedMs }
      }),
    )

    expect(waits.early).toBe(1)
    expect(waits.late).toBe(2)
    expect(waits.waitedMs).toBe(defaultBreathConfig.ceilingMs)
  })
})
