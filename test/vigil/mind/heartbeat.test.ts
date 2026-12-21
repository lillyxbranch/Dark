import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import {
  applyPace,
  arrive,
  type Breath,
  defaultBreathConfig,
  energyOf,
  firstBreath,
  restoreBreath,
} from "../../../src/vigil/mind/rhythm/breathing"
import { heartbeat } from "../../../src/vigil/mind/rhythm/heartbeat"
import { makeInbox } from "../../../src/vigil/mind/perception/inbox"
import { DAY, waitFor } from "../../support/fixtures"


describe("heartbeat: the loop that never stops by itself", () => {
  test("fires immediately, then once per fixed interval, and stops when interrupted", async () => {
    const program = Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const fiber = yield* heartbeat({
        interval: "1 minute",
        tick: () => Ref.update(ticks, (count) => count + 1),
      }).pipe(Effect.forkChild)

      yield* TestClock.adjust("2 minutes")
      const before = yield* Ref.get(ticks)
      yield* Fiber.interrupt(fiber)
      yield* TestClock.adjust("5 minutes")
      return { before, after: yield* Ref.get(ticks) }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.before).toBe(3) // t=0, t=1m, t=2m
    expect(result.after).toBe(3) // interrupted: time passing runs nothing
  })

  test("a failed tick never kills the loop", async () => {
    const program = Effect.gen(function* () {
      const ticks = yield* Ref.make(0)
      const failures = yield* Ref.make(0)
      const fiber = yield* heartbeat({
        interval: "1 minute",
        tick: () =>
          Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(ticks, (made) => made + 1)
            if (count === 2) return yield* Effect.fail("the second tick broke")
          }),
        onError: () => Ref.update(failures, (count) => count + 1),
      }).pipe(Effect.forkChild)

      yield* TestClock.adjust("2 minutes")
      const result = { ticks: yield* Ref.get(ticks), failures: yield* Ref.get(failures) }
      yield* Fiber.interrupt(fiber)
      return result
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result).toEqual({ ticks: 3, failures: 1 })
  })

  test("input wakes the loop before the interval elapses", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offer("knock")
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.length === 2))
      const beforeHour = yield* Ref.get(ticks)

      yield* TestClock.adjust("1 hour")
      const afterHour = yield* Ref.get(ticks)
      yield* Fiber.interrupt(fiber)
      return { beforeHour, afterHour }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.beforeHour).toEqual([[], ["knock"]])
    expect(result.afterHour).toEqual([[], ["knock"], []])
  })

  test("a quiet input waits for the beat; a salient one wakes the loop", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offer("quiet", { wake: false })
      yield* Effect.yieldNow
      const whileQuiet = yield* Ref.get(ticks)

      yield* inbox.offer("loud")
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.length === 2))
      const afterSalient = yield* Ref.get(ticks)

      yield* Fiber.interrupt(fiber)
      return { whileQuiet, afterSalient }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.whileQuiet).toEqual([[]])
    expect(result.afterSalient).toEqual([[], ["quiet", "loud"]])
  })

  test("a backlog is drained in order across ticks, nothing lost between them", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offerAll(["a", "b", "c", "d", "e"])
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.slice(1).flat().length === 5))
      const batches = yield* Ref.get(ticks)

      yield* Fiber.interrupt(fiber)
      return batches
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result[0]).toEqual([])
    expect(result.slice(1).flat()).toEqual(["a", "b", "c", "d", "e"])
  })

  test("a batch is capped per tick and the remainder waits in order", async () => {    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<number>()
      const ticks = yield* Ref.make<readonly (readonly number[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 hour",
        inbox,
        maxInputsPerTick: 2,
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* inbox.offerAll([1, 2, 3, 4, 5])
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.slice(1).flat().length === 5))
      const batches = yield* Ref.get(ticks)

      yield* Fiber.interrupt(fiber)
      return batches
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.slice(1).flat()).toEqual([1, 2, 3, 4, 5])
    expect(result.slice(1).every((batch) => batch.length <= 2)).toBe(true)
  })

  test("resting holds the inbox and keeps a fixed cadence, whatever the breath", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const breath = yield* Ref.make(firstBreath(DAY))
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 second",
        breath,
        localDay: Effect.succeed(DAY),
        inbox,
        resting: Effect.succeed(true),
        restInterval: "1 minute",
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* inbox.offer("a knock")
      yield* TestClock.adjust("2 minutes")
      const all = yield* Ref.get(ticks)
      // The knock was never taken: it is still waiting for waking.
      const waiting = yield* inbox.drain(1)
      yield* Fiber.interrupt(fiber)
      return { all, waiting }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    // t=0, 1m, 2m: three quiet rests, no input consumed.
    expect(result.all).toEqual([[], [], []])
    expect(result.waiting).toEqual(["a knock"])
  })

  test("waking ends rest: input is taken again and the breath paces the wait", async () => {
    const program = Effect.gen(function* () {
      const inbox = yield* makeInbox<string>()
      const resting = yield* Ref.make(true)
      const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
      const fiber = yield* heartbeat({
        interval: "1 second",
        inbox,
        resting: Ref.get(resting),
        restInterval: "1 minute",
        tick: (inputs) => Ref.update(ticks, (all) => [...all, inputs]),
      }).pipe(Effect.forkChild)

      yield* inbox.offer("a knock")
      yield* TestClock.adjust("1 minute")
      const whileResting = yield* Ref.get(ticks)
      yield* Ref.set(resting, false)
      // The resting wait already under way finishes before waking takes over.
      yield* TestClock.adjust("1 minute")
      yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.length > whileResting.length))
      const afterWaking = yield* Ref.get(ticks)
      yield* Fiber.interrupt(fiber)
      return { whileResting, afterWaking }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))
    expect(result.whileResting.flat()).toEqual([])
    expect(result.afterWaking.at(-1)).toEqual(["a knock"])
  })
})

describe("heartbeat: living on a breath", () => {
  test("idling stretches the wait between beats", async () => {
    const intervalMs = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            localDay: Effect.succeed(DAY),
            cost: 0,
            tick: () => Effect.void,
          }).pipe(Effect.forkChild)

          yield* TestClock.adjust("10 minutes")
          const intervalMs = (yield* Ref.get(breath)).intervalMs
          yield* Fiber.interrupt(fiber)
          return intervalMs
        }),
        TestClock.layer(),
      ),
    )

    expect(intervalMs).toBe(defaultBreathConfig.ceilingMs)
  })

  test("input cuts the wait short, reaches the tick, and snaps the breath to the floor", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const inbox = yield* makeInbox<string>()
          const ticks = yield* Ref.make<readonly (readonly string[])[]>([])
          const fiber = yield* heartbeat({
            interval: "1 hour",
            breath,
            inbox,
            localDay: Effect.succeed(DAY),
            cost: 0,
            tick: (input) => Ref.update(ticks, (all) => [...all, input]),
          }).pipe(Effect.forkChild)

          yield* Effect.yieldNow
          yield* inbox.offer("a knock")
          yield* waitFor(Effect.map(Ref.get(ticks), (all) => all.length === 2))
          const intervalMs = (yield* Ref.get(breath)).intervalMs
          yield* Fiber.interrupt(fiber)
          return { intervalMs, ticks: yield* Ref.get(ticks) }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.ticks[1]).toEqual(["a knock"])
    expect(result.intervalMs).toBe(defaultBreathConfig.floorMs)
  })

  test("the budget rolls with the local day it is given, never the wall date", async () => {
    const config = { ...defaultBreathConfig, dailyBudget: 10_000 }
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const day = yield* Ref.make("day one")
          const breath = yield* Ref.make(firstBreath("day one"))
          const energies: number[] = []
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            breathConfig: config,
            localDay: Ref.get(day),
            cost: 5_000,
            tick: () =>
              Effect.gen(function* () {
                energies.push(energyOf(yield* Ref.get(breath), config))
              }),
          }).pipe(Effect.forkChild)

          // First beat: a full budget is felt before it is spent.
          yield* waitFor(Effect.map(Ref.get(breath), (current) => current.spent === 5_000))
          // Dawn: the local day changes while the wall date does not.
          yield* Ref.set(day, "day two")
          yield* TestClock.adjust("1 minute")
          yield* Effect.yieldNow
          yield* Effect.yieldNow
          const final = yield* Ref.get(breath)
          yield* Fiber.interrupt(fiber)
          return { energies, final }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.energies[0]).toBe(1)
    // The first beat of the new day wakes full instead of carrying the old
    // day's exhaustion, and the one after it is half-spent again.
    expect(result.energies[1]).toBe(1)
    expect(result.energies[2]).toBe(0.5)
    expect(result.final.day).toBe("day two")
  })

  test("a pace update is waited as its pace, not stretched by the next idle beat", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(arrive(firstBreath(DAY)))
          const ticks = yield* Ref.make(0)
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            localDay: Effect.succeed(DAY),
            cost: 0,
            tick: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(ticks, (made) => made + 1)
                // Snap picks an eager pace on the first beat.
                if (count === 1) yield* Ref.update(breath, (before) => applyPace(before, "eager"))
              }),
          }).pipe(Effect.forkChild)

          // The wait after the pace is the pace itself: 8 s.
          yield* TestClock.adjust("8 seconds")
          const atEight = yield* Ref.get(ticks)
          // Without the skipped growth the next wait would be 12 s; with it, 8 s.
          yield* TestClock.adjust("8 seconds")
          const atSixteen = yield* Ref.get(ticks)
          yield* Fiber.interrupt(fiber)
          return { atEight, atSixteen }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.atEight).toBe(2)
    expect(result.atSixteen).toBe(3)
  })

  test("a spent budget slows the heartbeat", async () => {
    const config = { ...defaultBreathConfig, dailyBudget: 10_000 }
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const ticks = yield* Ref.make(0)
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            breathConfig: config,
            localDay: Effect.succeed(DAY),
            cost: 5_000,
            tick: () => Ref.update(ticks, (count) => count + 1),
          }).pipe(Effect.forkChild)

          // One beat spent half the budget: the next wait is twice the base - 20s.
          yield* TestClock.adjust("19 seconds")
          const beforeDue = yield* Ref.get(ticks)
          yield* TestClock.adjust("1 second")
          const atDue = yield* Ref.get(ticks)
          const energy = energyOf(yield* Ref.get(breath), config)
          yield* Fiber.interrupt(fiber)
          return { beforeDue, atDue, energy }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.beforeDue).toBe(1)
    expect(result.atDue).toBe(2)
    // The second beat spent the rest of the budget.
    expect(result.energy).toBe(0)
  })

  test("with the hard stop on, an exhausted budget ends the loop cleanly instead of waiting", async () => {
    const config = { ...defaultBreathConfig, dailyBudget: 1_000, hardStop: true }
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const ticks = yield* Ref.make(0)
          const stopped = yield* Ref.make(false)
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            breathConfig: config,
            localDay: Effect.succeed(DAY),
            cost: 1_000,
            tick: () => Ref.update(ticks, (count) => count + 1),
            onStopped: Ref.set(stopped, true),
          }).pipe(Effect.forkChild)

          // The first beat spends the whole day: the loop stops by itself.
          yield* waitFor(Ref.get(stopped))
          const ticksAtStop = yield* Ref.get(ticks)
          yield* waitFor(Effect.sync(() => fiber.pollUnsafe() !== undefined))
          const finished = fiber.pollUnsafe() !== undefined
          yield* TestClock.adjust("10 minutes")
          return { ticksAtStop, ticksLater: yield* Ref.get(ticks), finished }
        }),
        TestClock.layer(),
      ),
    )

    expect(result).toEqual({ ticksAtStop: 1, ticksLater: 1, finished: true })
  })

  test("without the hard stop, an exhausted budget only slows the loop", async () => {
    const config = { ...defaultBreathConfig, dailyBudget: 1_000, hardStop: false }
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const ticks = yield* Ref.make(0)
          const stopped = yield* Ref.make(false)
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            breathConfig: config,
            localDay: Effect.succeed(DAY),
            cost: 1_000,
            tick: () => Ref.update(ticks, (count) => count + 1),
            onStopped: Ref.set(stopped, true),
          }).pipe(Effect.forkChild)

          yield* TestClock.adjust("10 minutes")
          const ticksLater = yield* Ref.get(ticks)
          const running = fiber.pollUnsafe() === undefined
          const stoppedNow = yield* Ref.get(stopped)
          yield* Fiber.interrupt(fiber)
          return { ticksLater, running, stoppedNow }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.ticksLater).toBeGreaterThan(1)
    expect(result.running).toBe(true)
    expect(result.stoppedNow).toBe(false)
  })

  test("a tick that reports its spend is charged that instead of the nominal cost", async () => {
    const spent = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            localDay: Effect.succeed(DAY),
            cost: 1_000,
            tick: () => Effect.succeed(250),
          }).pipe(Effect.forkChild)

          yield* waitFor(Effect.map(Ref.get(breath), (current) => current.spent > 0))
          const current = yield* Ref.get(breath)
          yield* Fiber.interrupt(fiber)
          return current.spent
        }),
        TestClock.layer(),
      ),
    )

    expect(spent).toBe(250)
  })

  test("every change of breath is handed back, so it can be saved", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const breath = yield* Ref.make(firstBreath(DAY))
          const saved: Breath[] = []
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            localDay: Effect.succeed(DAY),
            cost: 1_000,
            tick: () => Effect.void,
            onBreath: (next) => Effect.sync(() => void saved.push(next)),
          }).pipe(Effect.forkChild)

          yield* TestClock.adjust("1 minute")
          yield* Fiber.interrupt(fiber)
          return { saved, current: yield* Ref.get(breath) }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.saved.length).toBeGreaterThan(0)
    expect(result.saved.at(-1)).toEqual(result.current)
  })

  test("a restarted heartbeat resumes the saved breath instead of rushing", async () => {
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const saved = restoreBreath(
            { intervalMs: defaultBreathConfig.ceilingMs, idleBeats: 4, day: DAY, spent: 0 },
            DAY,
          )
          const breath = yield* Ref.make(saved)
          const ticks = yield* Ref.make(0)
          const fiber = yield* heartbeat({
            interval: "1 minute",
            breath,
            localDay: Effect.succeed(DAY),
            cost: 0,
            tick: () => Ref.update(ticks, (count) => count + 1),
          }).pipe(Effect.forkChild)

          yield* TestClock.adjust("19 seconds")
          const early = yield* Ref.get(ticks)
          yield* TestClock.adjust("1 second")
          const late = yield* Ref.get(ticks)
          yield* Fiber.interrupt(fiber)
          return { early, late }
        }),
        TestClock.layer(),
      ),
    )

    expect(result.early).toBe(1)
    expect(result.late).toBe(2)
  })
})
