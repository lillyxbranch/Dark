import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { isRetryable, SubqError } from "../../src/providers/subq/http"
import { makeSavant } from "../../src/providers/subq/savant"
import { makeSnap } from "../../src/providers/subq/snap"
import type { DecisionRequest } from "../../src/vigil/mind/subconscious"

/** One trivial question: the deadline, not the answer, is under test. */
const decision: DecisionRequest = {
  input: ["It is late."],
  questions: [{ type: "predicate", name: "sleep", instructions: "Should I sleep?" }],
}

/** The test clock's time, read safely from inside a program. */
const now = TestClock.testClockWith((clock) => Effect.sync(() => clock.currentTimeMillisUnsafe()))

/** A fetch that never answers, recording the abort signal every attempt was given. */
const neverAnsweringFetch = () => {
  const signals: AbortSignal[] = []
  const fetchImpl = ((_input: string | URL | Request, init?: RequestInit) => {
    if (init?.signal != null) signals.push(init.signal)
    return new Promise<Response>(() => {})
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, signals }
}

/**
 * An SSE response that sends one chunk and then stalls forever, noticing when
 * the reader gives up on it.
 */
const stallingStream = () => {
  const state = { cancelled: false }
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "one" } }] })}\n\n`),
      )
      // Never enqueue another chunk, never close: the stream just sits there.
    },
    cancel() {
      state.cancelled = true
    },
  })
  return { response: new Response(body, { headers: { "content-type": "text/event-stream" } }), state }
}

describe("SubQ deadlines: every network wait is bounded", () => {
  test("a fetch that never answers is aborted at the TTFB deadline and retried within the attempt bound", async () => {
    const fake = neverAnsweringFetch()

    const program = Effect.gen(function* () {
      const model = makeSavant({
        apiKey: "test-key",
        fetch: fake.fetch,
        attempts: 1,
        sleep: () => Effect.void,
      })
      const fiber = yield* model.generate("hello").pipe(Effect.flip, Effect.forkChild)
      // One deadline per attempt: the first times out, the retry times out too.
      yield* TestClock.adjust("60 seconds")
      yield* TestClock.adjust("60 seconds")
      const error = yield* Fiber.join(fiber)
      const at = yield* now
      // No timer is left behind: advancing past every deadline runs nothing.
      const callsBefore = fake.signals.length
      yield* TestClock.adjust("1 hour")
      return {
        error,
        at,
        callsBefore,
        callsAfter: fake.signals.length,
        aborted: fake.signals.map((signal) => signal.aborted),
      }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(result.callsAfter).toBe(result.callsBefore)
    expect(result.aborted).toEqual([true, true])
    expect(result.error).toBeInstanceOf(SubqError)
    expect(result.error.status).toBe(0)
    expect(result.error.code).toBe("timeout")
    expect(isRetryable(result.error)).toBe(true)
    expect(result.at).toBe(120_000)
  })

  test("a stream that sends one chunk then stalls is aborted at the idle deadline and not replayed", async () => {
    const stream = stallingStream()
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return stream.response
    }) as unknown as typeof fetch

    const program = Effect.gen(function* () {
      const model = makeSavant({ apiKey: "test-key", fetch: fetchImpl, sleep: () => Effect.void })
      const fiber = yield* model.generate("hello").pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("30 seconds")
      const error = yield* Fiber.join(fiber)
      const at = yield* now
      return { error, at }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(calls).toBe(1)
    expect(stream.state.cancelled).toBe(true)
    expect(result.error).toBeInstanceOf(SubqError)
    expect(result.error.code).toBe("timeout")
    expect(result.error.status).toBe(0)
    // Bytes arrived: replaying would duplicate the work already done.
    expect(isRetryable(result.error)).toBe(false)
    expect(result.at).toBe(30_000)
  })

  test("a response whose body never arrives is cut off at Snap's total deadline", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      // Headers arrive; the body then never sends a byte.
      const body = new ReadableStream<Uint8Array>({ start() {} })
      return new Response(body, { headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch

    const program = Effect.gen(function* () {
      const decide = makeSnap({ apiKey: "test-key", fetch: fetchImpl, sleep: () => Effect.void })
      const fiber = yield* decide(decision).pipe(Effect.flip, Effect.forkChild)
      yield* TestClock.adjust("2 minutes")
      const error = yield* Fiber.join(fiber)
      const at = yield* now
      return { error, at }
    })

    const result = await Effect.runPromise(Effect.provide(program, TestClock.layer()))

    expect(calls).toBe(1)
    const error = result.error as SubqError
    expect(error).toBeInstanceOf(SubqError)
    expect(error.code).toBe("timeout")
    expect(error.status).toBe(0)
    expect(isRetryable(error)).toBe(false)
    expect(result.at).toBe(120_000)
  })
})
