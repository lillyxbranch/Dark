import { expect, test } from "bun:test"
import { Effect, Fiber, Ref, Semaphore, type Scope } from "effect"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { darkMain, DarkBootError } from "../../src/dark/boot/dark"
import type { RoomRuntimeOptions } from "../../src/dark/boot/room"
import type { DarkOptions } from "../../src/dark/cli/options"
import type { RoomLayout } from "../../src/dark/rooms/layout"

/** A world of three named rooms, no Amazon, in `root`. */
const options = (root: string, overrides: Partial<DarkOptions> = {}): DarkOptions => ({
  worldDir: root,
  rooms: ["room-a", "room-b", "room-c"],
  capacity: 3,
  maxConcurrentRequests: 4,
  amazon: false,
  onlyAmazon: false,
  once: false,
  notes: [],
  ...overrides,
})

test("booting more rooms than the world's capacity refuses with a clear error", async () => {
  const root = mkdtempSync(join(tmpdir(), "dark-capacity-"))
  try {
    const error = await Effect.runPromise(Effect.flip(darkMain(options(root, { capacity: 2 }))))

    expect(error).toBeInstanceOf(DarkBootError)
    expect(error.message).toContain("3 rooms")
    expect(error.message).toContain("capacity 2")
    // The refusal is a configuration error, before anything of the world exists.
    expect(existsSync(join(root, "logs"))).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("rooms discovered under the world count against capacity too", async () => {
  const root = mkdtempSync(join(tmpdir(), "dark-capacity-found-"))
  try {
    for (const id of ["room-a", "room-b", "room-c"]) mkdirSync(join(root, "rooms", id), { recursive: true })

    const error = await Effect.runPromise(Effect.flip(darkMain(options(root, { rooms: [], capacity: 2 }))))

    expect(error).toBeInstanceOf(DarkBootError)
    expect(error.message).toContain("3 rooms")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("booting exactly as many rooms as capacity holds starts them all", async () => {
  const root = mkdtempSync(join(tmpdir(), "dark-capacity-ok-"))
  try {
    const started = await Effect.runPromise(
      Effect.gen(function* () {
        const seen = yield* Ref.make<readonly string[]>([])
        const room = (layout: RoomLayout): Effect.Effect<void, never, Scope.Scope> =>
          Ref.update(seen, (all) => [...all, layout.id]).pipe(Effect.andThen(Effect.never))
        const world = yield* darkMain(options(root, { capacity: 3 }), { room }).pipe(Effect.forkChild)

        const deadline = Date.now() + 20_000
        let ids = yield* Ref.get(seen)
        while (ids.length < 3) {
          if (Date.now() > deadline) yield* Effect.die(`only booted ${JSON.stringify(ids)}`)
          yield* Effect.sleep(5)
          ids = yield* Ref.get(seen)
        }
        yield* Fiber.interrupt(world)
        return ids
      }),
    )

    expect([...started].sort()).toEqual(["room-a", "room-b", "room-c"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("every room shares the world's one request limiter, sized by the option", async () => {
  const root = mkdtempSync(join(tmpdir(), "dark-limiter-"))
  try {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const limiters = yield* Ref.make<readonly Semaphore.Semaphore[]>([])
        const room = (_layout: RoomLayout, runtime: RoomRuntimeOptions): Effect.Effect<void, never, Scope.Scope> =>
          Effect.gen(function* () {
            const limiter = runtime.limiter
            if (limiter !== undefined) yield* Ref.update(limiters, (all) => [...all, limiter])
            yield* Effect.never
          })
        const world = yield* darkMain(options(root, { maxConcurrentRequests: 2 }), { room }).pipe(Effect.forkChild)

        const deadline = Date.now() + 20_000
        let seen = yield* Ref.get(limiters)
        while (seen.length < 2) {
          if (Date.now() > deadline) yield* Effect.die(`only ${seen.length} rooms started`)
          yield* Effect.sleep(5)
          seen = yield* Ref.get(limiters)
        }
        yield* Fiber.interrupt(world)

        // One semaphore for the whole world, and exactly the configured size.
        const shared = seen[0] as Semaphore.Semaphore
        const two = yield* Semaphore.takeIfAvailable(shared, 2)
        const third = yield* Semaphore.takeIfAvailable(shared, 1)
        yield* Semaphore.release(shared, 2)
        return { seen, two, third }
      }),
    )

    expect(outcome.seen[0]).toBe(outcome.seen[1])
    expect(outcome.two).toBe(true)
    expect(outcome.third).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
