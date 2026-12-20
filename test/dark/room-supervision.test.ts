import { expect, test } from "bun:test"
import { Cause, Effect, Exit, Fiber, Ref, type Scope } from "effect"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { darkMain } from "../../src/dark/boot/dark"
import type { RoomRuntimeOptions } from "../../src/dark/boot/room"
import type { DarkOptions } from "../../src/dark/cli/options"
import type { RoomLayout } from "../../src/dark/rooms/layout"

/** A world of two named rooms, no Amazon, in `root`. */
const options = (root: string): DarkOptions => ({
  worldDir: root,
  rooms: ["room-a", "room-b"],
  capacity: 10,
  maxConcurrentRequests: 4,
  amazon: false,
  onlyAmazon: false,
  once: false,
  notes: [],
})

/** What a scripted room did, in the order it did it. */
interface Seen {
  readonly kind: "start" | "finalize" | "tick"
  readonly room: string
  readonly attempt: number
}

const roomProgram =
  (events: Ref.Ref<readonly Seen[]>, attempts: Ref.Ref<Readonly<Record<string, number>>>, siblingTicks: Ref.Ref<number>) =>
  (layout: RoomLayout, _runtime: RoomRuntimeOptions): Effect.Effect<void, never, Scope.Scope> =>
    Effect.gen(function* () {
      const counts = yield* Ref.updateAndGet(attempts, (held) => ({
        ...held,
        [layout.id]: (held[layout.id] ?? 0) + 1,
      }))
      const attempt = counts[layout.id] ?? 1
      const note = (kind: Seen["kind"]) => Ref.update(events, (all) => [...all, { kind, room: layout.id, attempt }])

      yield* note("start")
      yield* Effect.addFinalizer(() => note("finalize"))

      if (layout.id === "room-b") {
        yield* Effect.forever(
          Effect.sleep(5).pipe(
            Effect.andThen(Ref.update(siblingTicks, (count) => count + 1)),
            Effect.andThen(note("tick")),
          ),
        )
      }

      for (let tick = 1; ; tick++) {
        // The first life breaks on its second tick; the rest live on.
        if (attempt === 1 && tick === 2) return yield* Effect.die("the room broke on its second tick")
        yield* note("tick")
        yield* Effect.sleep(5)
      }
    })

/** Poll `predicate` over the collected events until it holds, or fail the test. */
const waitFor = (events: Ref.Ref<readonly Seen[]>, predicate: (all: readonly Seen[]) => boolean) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 20_000
    for (;;) {
      const all = yield* Ref.get(events)
      if (predicate(all)) return all
      if (Date.now() > deadline) return yield* Effect.die(`condition never held: ${JSON.stringify(all)}`)
      yield* Effect.sleep(5)
    }
  })

/** Room-b ticks that happened after room-a's given attempt started. */
const siblingTicksAfter = (all: readonly Seen[], attempt: number): number => {
  const restart = all.findIndex((event) => event.kind === "start" && event.room === "room-a" && event.attempt === attempt)
  if (restart < 0) return 0
  return all.slice(restart).filter((event) => event.kind === "tick" && event.room === "room-b").length
}

const readWorldLog = (root: string): readonly { readonly type: string; readonly data: Record<string, unknown> }[] => {
  const path = join(root, "logs", "dark.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
}

test(
  "a room that defects on its second tick restarts while sibling rooms keep ticking",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-supervised-"))
    try {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const events = yield* Ref.make<readonly Seen[]>([])
          const attempts = yield* Ref.make<Readonly<Record<string, number>>>({})
          const siblingTicks = yield* Ref.make(0)

          const world = yield* darkMain(options(root), {
            room: roomProgram(events, attempts, siblingTicks),
            supervision: { initialDelayMs: 5, maxDelayMs: 20, resetAfterMs: 60_000, maxConsecutiveCrashes: 3 },
          }).pipe(Effect.forkChild)

          const all = yield* waitFor(events, (seen) => siblingTicksAfter(seen, 2) >= 3)
          yield* Fiber.interrupt(world)
          const exit = yield* Fiber.await(world)
          return { all, exit, ticks: yield* Ref.get(siblingTicks) }
        }),
      )

      // The first attempt's finalizers finished before the second attempt began.
      const finalized = outcome.all.findIndex((event) => event.kind === "finalize" && event.attempt === 1)
      const restarted = outcome.all.findIndex((event) => event.kind === "start" && event.attempt === 2)
      expect(finalized).toBeGreaterThanOrEqual(0)
      expect(finalized).toBeLessThan(restarted)
      // The sibling never stopped ticking through the crash and restart.
      expect(outcome.ticks).toBeGreaterThanOrEqual(3)
      // A clean interrupt is not a failure.
      expect(Exit.isSuccess(outcome.exit) || Cause.hasInterruptsOnly(outcome.exit.cause)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 60_000 },
)

test(
  "a room that keeps crashing is quarantined and the quarantine is logged",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-quarantine-"))
    try {
      const runs = await Effect.runPromise(
        Effect.gen(function* () {
          const attempts = yield* Ref.make(0)
          const room = (layout: RoomLayout): Effect.Effect<void, never, Scope.Scope> =>
            layout.id === "room-a"
              ? Ref.update(attempts, (count) => count + 1).pipe(Effect.andThen(Effect.die("always broken")))
              : Effect.forever(Effect.sleep(5))

          const world = yield* darkMain(options(root), {
            room,
            supervision: { initialDelayMs: 1, maxDelayMs: 4, resetAfterMs: 60_000, maxConsecutiveCrashes: 3 },
          }).pipe(Effect.forkChild)

          const deadline = Date.now() + 20_000
          while (!readWorldLog(root).some((event) => event.type === "dark.room.quarantined")) {
            if (Date.now() > deadline) return yield* Effect.die(`never quarantined: ${JSON.stringify(readWorldLog(root))}`)
            yield* Effect.sleep(5)
          }
          // Quarantine means stopped: no fourth attempt ever starts.
          const before = yield* Ref.get(attempts)
          yield* Effect.sleep(100)
          const after = yield* Ref.get(attempts)
          yield* Fiber.interrupt(world)
          return { before, after, log: readWorldLog(root) }
        }),
      )

      expect(runs.before).toBe(3)
      expect(runs.after).toBe(3)
      expect(runs.log.filter((event) => event.type === "dark.room.crashed")).toHaveLength(3)
      const quarantined = runs.log.filter((event) => event.type === "dark.room.quarantined")
      expect(quarantined).toHaveLength(1)
      expect(quarantined[0]?.data.room).toBe("room-a")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 60_000 },
)
