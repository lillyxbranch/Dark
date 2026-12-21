import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Semaphore, Cause } from "effect"
import { makeMaintenance } from "../../src/dark/boot/maintenance"
import type { SleepJob } from "../../src/vigil/mind/sleep/schedule"
import { waitFor } from "../support/fixtures"

const job = (name: SleepJob["name"], run: SleepJob["run"]): SleepJob => ({ name, run })

describe("maintenance: one worker per room", () => {
  test("a job fired while another runs waits, then runs", async () => {
    const order: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance()
        const gate = yield* Deferred.make<void>()
        maintenance.submit(
          job(
            "day pages",
            Effect.gen(function* () {
              order.push("first started")
              yield* Deferred.await(gate)
              order.push("first done")
            }),
          ),
        )
        maintenance.submit(job("decay", Effect.sync(() => order.push("second"))))

        // The first job is running and blocked; the second cannot start yet.
        yield* waitFor(Effect.sync(() => order.length === 1))
        expect(order).toEqual(["first started"])

        yield* Deferred.succeed(gate, undefined)
        yield* waitFor(Effect.sync(() => order.length === 3))
        expect(order).toEqual(["first started", "first done", "second"])

        yield* maintenance.close
      }),
    )
  })

  test("closing interrupts the in-flight job before it returns, and nothing writes after", async () => {
    const events: string[] = []
    const writes: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance()
        maintenance.submit(
          job(
            "day pages",
            Effect.gen(function* () {
              events.push("job started")
              writes.push("write before")
              yield* Effect.never
              writes.push("write after")
            }).pipe(Effect.onInterrupt(() => Effect.sync(() => events.push("job interrupted")))),
          ),
        )

        yield* waitFor(Effect.sync(() => events.length === 1))
        yield* maintenance.close
        events.push("closed")
      }),
    )

    // The spy proves the order: the job was interrupted and settled before close returned.
    expect(events).toEqual(["job started", "job interrupted", "closed"])
    expect(writes).toEqual(["write before"])
  })

  test("a failing job is reported and the worker lives on", async () => {
    const failures: string[] = []
    let ran = false
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance({ onError: (name) => failures.push(name) })
        maintenance.submit(job("decay", Effect.fail("the mind broke")))
        maintenance.submit(job("rehearsal", Effect.sync(() => void (ran = true))))

        yield* waitFor(Effect.sync(() => ran))
        yield* maintenance.close
      }),
    )

    expect(failures).toEqual(["decay"])
    expect(ran).toBe(true)
  })

  test("shutdown waits no longer than the grace period", async () => {
    const events: string[] = []
    const startedAt = Date.now()
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance({ grace: "20 millis" })
        maintenance.submit(
          job(
            "reflection",
            Effect.gen(function* () {
              events.push("job started")
              // Ignores interruption for a quarter second: longer than the grace.
              yield* Effect.uninterruptible(Effect.sleep("250 millis"))
              events.push("job finished")
            }),
          ),
        )

        yield* waitFor(Effect.sync(() => events.length === 1))
        yield* maintenance.close
      }),
    )

    expect(Date.now() - startedAt).toBeLessThan(200)
  })

  test("a full queue drops the extra job instead of growing", async () => {
    const dropped: string[] = []
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance({ capacity: 1, onDrop: (name) => dropped.push(name) })
        const gate = yield* Deferred.make<void>()
        let running = false
        maintenance.submit(
          job("day pages", Effect.sync(() => void (running = true)).pipe(Effect.andThen(Deferred.await(gate)))),
        )
        // The running job is off the queue, so one waits and the next drops.
        yield* waitFor(Effect.sync(() => running))
        maintenance.submit(job("decay", Effect.void))
        maintenance.submit(job("reflection", Effect.void))

        yield* Deferred.succeed(gate, undefined)
        yield* maintenance.close
      }),
    )

    expect(dropped).toEqual(["reflection"])
  })

  test("the semaphore is one permit, shared with continuous consolidation", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance()
        // One permit: a second immediate take fails while the first is held.
        expect(yield* Semaphore.takeIfAvailable(maintenance.semaphore, 1)).toBe(true)
        expect(yield* Semaphore.takeIfAvailable(maintenance.semaphore, 1)).toBe(false)
        yield* Semaphore.release(maintenance.semaphore, 1)
        yield* maintenance.close
      }),
    )
  })

  test("a handed-over job can be awaited, and its failure reaches the one who handed it over", async () => {
    const order: string[] = []
    let failure: unknown = null
    let workerLived = false
    await Effect.runPromise(
      Effect.gen(function* () {
        const maintenance = yield* makeMaintenance()
        yield* maintenance.run(
          job(
            "distillation",
            Effect.sync(() => {
              order.push("ran")
            }),
          ),
        )
        expect(order).toEqual(["ran"])
        // A failed job rejects the wait, but the worker survives for the next.
        failure = yield* maintenance
          .run(job("linking", Effect.fail("the notes would not settle")))
          .pipe(Effect.catchCause((cause) => Effect.succeed(Cause.squash(cause))))
        yield* maintenance.run(job("decay", Effect.sync(() => void (workerLived = true))))
        yield* maintenance.close
      }),
    )
    expect(failure).toBe("the notes would not settle")
    expect(workerLived).toBe(true)
  })
})
