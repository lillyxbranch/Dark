import { expect, test } from "bun:test"
import { Effect, Fiber, Semaphore } from "effect"
import { makeSavant } from "../../src/providers/subq/savant"
import { makeSnap } from "../../src/providers/subq/snap"
import type { DecisionRequest } from "../../src/vigil/mind/subconscious"

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })

/**
 * A fetch that holds every request open until it is released, counting how
 * many ever ran at once. Nothing here touches the network.
 */
const gatedFetch = () => {
  let inFlight = 0
  let max = 0
  const waiting: Array<() => void> = []
  const fetchImpl = (async (input: string | URL | Request) => {
    inFlight += 1
    max = Math.max(max, inFlight)
    await new Promise<void>((resolve) => waiting.push(resolve))
    inFlight -= 1
    return String(input).endsWith("/systemone")
      ? json({ answers: { sleep: { type: "noul", noul: 0.9 } } })
      : json({ choices: [{ index: 0, message: { content: "ok" }, finish_reason: "stop" }] })
  }) as unknown as typeof fetch
  return {
    fetch: fetchImpl,
    waiting,
    release: () => waiting.shift()?.(),
    max: () => max,
  }
}

type Gate = ReturnType<typeof gatedFetch>

/** Let forked requests run until at least `count` are held at the gate. */
const waitForGate = (gate: Gate, count: number) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 5_000
    while (gate.waiting.length < count) {
      if (Date.now() > deadline) yield* Effect.die(`only ${gate.waiting.length} requests reached the gate`)
      yield* Effect.sleep(1)
    }
  })

const decision: DecisionRequest = {
  input: ["It is late."],
  questions: [{ type: "predicate", name: "sleep", instructions: "Should I sleep?" }],
}

test("Savant requests never run past the world's semaphore", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const limiter = yield* Semaphore.make(2)
      const gate = gatedFetch()
      const model = makeSavant({ apiKey: "test-key", fetch: gate.fetch, limiter })

      const fibers = []
      for (let index = 0; index < 6; index++) {
        fibers.push(yield* model.generate("hello").pipe(Effect.forkChild))
      }

      // Two permits: exactly two requests are admitted, the rest wait.
      yield* waitForGate(gate, 2)
      const admitted = gate.waiting.length
      for (let released = 0; released < 6; released++) {
        yield* waitForGate(gate, 1)
        gate.release()
      }
      yield* Fiber.joinAll(fibers)
      return { admitted, max: gate.max() }
    }),
  )

  expect(result.admitted).toBe(2)
  expect(result.max).toBe(2)
})

test("Savant and Snap share one world-wide semaphore", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const limiter = yield* Semaphore.make(1)
      const gate = gatedFetch()
      const model = makeSavant({ apiKey: "test-key", fetch: gate.fetch, limiter })
      const decide = makeSnap({ apiKey: "test-key", fetch: gate.fetch, limiter })

      const fibers = [
        yield* model.generate("hello").pipe(Effect.forkChild),
        yield* decide(decision).pipe(Effect.forkChild),
      ]

      // One permit for the whole world: the second request waits behind the first.
      yield* waitForGate(gate, 1)
      const admitted = gate.waiting.length
      for (let released = 0; released < 2; released++) {
        yield* waitForGate(gate, 1)
        gate.release()
      }
      yield* Fiber.joinAll(fibers)
      return { admitted, max: gate.max() }
    }),
  )

  expect(result.admitted).toBe(1)
  expect(result.max).toBe(1)
})
