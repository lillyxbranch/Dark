import { describe, expect, test } from "bun:test"
import { Effect, Fiber, Ref } from "effect"
import { TestClock } from "effect/testing"
import { superviseRoom } from "../../src/dark/boot/supervisor"
import type { EventLog } from "../../src/dark/logging/event-log"

interface Emitted {
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
}

/** A log that keeps what was emitted so a test can read it after the fact. */
const collect = (): { readonly events: Emitted[]; readonly log: EventLog } => {
  const events: Emitted[] = []
  return {
    events,
    log: {
      emit: (input) => {
        events.push({ type: input.type, data: input.data ?? {} })
      },
      setContext: () => {},
      flush: async () => {},
      flushSync: () => {},
    },
  }
}

const retries = (events: readonly Emitted[]): readonly unknown[] =>
  events.filter((event) => event.type === "dark.room.crashed").map((event) => event.data.retryInMs)

describe("superviseRoom: a room is kept alive across crashes", () => {
  test("a crash restarts the room only after its attempt's finalizers finish", async () => {
    const timeline = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const runs = yield* Ref.make(0)
          const marks: string[] = []
          const { log } = collect()
          const program = Effect.gen(function* () {
            const run = yield* Ref.updateAndGet(runs, (count) => count + 1)
            marks.push(`start:${run}`)
            yield* Effect.addFinalizer(() => Effect.sync(() => marks.push(`end:${run}`)))
            if (run < 3) return yield* Effect.die(new Error(`crash ${run}`))
            yield* Effect.never
          })

          const fiber = yield* superviseRoom(program, { roomId: "room-a", log }).pipe(Effect.scoped, Effect.forkChild)
          // Through the 1 s and 2 s waits: the third attempt is the one that lives.
          yield* TestClock.adjust("10 seconds")
          yield* Fiber.interrupt(fiber)
          return marks
        }),
        TestClock.layer(),
      ),
    )

    expect(timeline).toEqual(["start:1", "end:1", "start:2", "end:2", "start:3", "end:3"])
  })

  test("the wait doubles per crash, caps at a minute, and every crash is logged", async () => {
    const logged = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const { events, log } = collect()
          const fiber = yield* superviseRoom(Effect.die("always broken"), {
            roomId: "room-a",
            log,
            // A high threshold so this test sees the backoff, not the quarantine.
            config: { maxConsecutiveCrashes: 100 },
          }).pipe(Effect.scoped, Effect.forkChild)

          yield* TestClock.adjust("3 minutes")
          yield* Fiber.interrupt(fiber)
          return events
        }),
        TestClock.layer(),
      ),
    )

    expect(retries(logged)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000])
  })

  test("a life that lasted five stable minutes starts the backoff over", async () => {
    const logged = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const { events, log } = collect()
          const runs = yield* Ref.make(0)
          const program = Effect.gen(function* () {
            const run = yield* Ref.updateAndGet(runs, (count) => count + 1)
            // The fourth life is long: it survives past the reset window.
            if (run === 4) yield* Effect.sleep("5 minutes")
            yield* Effect.die(new Error(`crash ${run}`))
          })

          const fiber = yield* superviseRoom(program, {
            roomId: "room-a",
            log,
            config: { maxConsecutiveCrashes: 100 },
          }).pipe(Effect.scoped, Effect.forkChild)

          yield* TestClock.adjust("7 seconds")
          // The fourth attempt is now sleeping through its stable five minutes.
          yield* TestClock.adjust("5 minutes")
          yield* TestClock.adjust("1 second")
          yield* Fiber.interrupt(fiber)
          return events
        }),
        TestClock.layer(),
      ),
    )

    expect(retries(logged)).toEqual([1_000, 2_000, 4_000, 1_000, 2_000])
  })

  test("after the threshold the room is quarantined: no further attempts", async () => {
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const { events, log } = collect()
          const runs = yield* Ref.make(0)
          const program = Ref.update(runs, (count) => count + 1).pipe(
            Effect.andThen(Effect.die("always broken")),
          )

          const fiber = yield* superviseRoom(program, {
            roomId: "room-a",
            log,
            config: { maxConsecutiveCrashes: 3 },
          }).pipe(Effect.scoped, Effect.forkChild)

          yield* TestClock.adjust("1 minute")
          // Quarantine ends the supervisor by itself; the await proves it did.
          yield* Fiber.await(fiber)
          return {
            runs: yield* Ref.get(runs),
            events,
          }
        }),
        TestClock.layer(),
      ),
    )

    expect(outcome.runs).toBe(3)
    expect(outcome.events.filter((event) => event.type === "dark.room.crashed")).toHaveLength(3)
    expect(outcome.events.filter((event) => event.type === "dark.room.quarantined")).toHaveLength(1)
    expect(outcome.events.at(-1)?.type).toBe("dark.room.quarantined")
  })

  test("an interrupted room is not a crash: it is not restarted and its finalizers ran", async () => {
    const outcome = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const { events, log } = collect()
          const runs = yield* Ref.make(0)
          const closed = yield* Ref.make(false)
          const program = Effect.gen(function* () {
            yield* Ref.update(runs, (count) => count + 1)
            yield* Effect.addFinalizer(() => Ref.set(closed, true))
            yield* Effect.never
          })

          const fiber = yield* superviseRoom(program, { roomId: "room-a", log }).pipe(Effect.scoped, Effect.forkChild)
          yield* TestClock.adjust("10 minutes")
          yield* Fiber.interrupt(fiber)
          return { runs: yield* Ref.get(runs), closed: yield* Ref.get(closed), events }
        }),
        TestClock.layer(),
      ),
    )

    expect(outcome.runs).toBe(1)
    expect(outcome.closed).toBe(true)
    expect(outcome.events).toEqual([])
  })
})
