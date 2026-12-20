import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { isRetryable, SubqError } from "../../src/providers/subq/http"
import { makeSavant } from "../../src/providers/subq/savant"

/** A SubqError with only the fields the retry policy reads. */
const errorOf = (fields: { status: number; code: string; retryable?: boolean }): SubqError =>
  new SubqError({ message: "boom", ...fields })

/** An SSE body that ends without [DONE]: the answer was cut off mid-stream. */
const truncatedStream = (): Response =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "half" } }] })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )

/** An SSE body that carries one answer and closes properly. */
const completeStream = (content: string): Response =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )

/** A fetch that always fails like a dropped connection (a TCP reset). */
const resettingFetch = (): { fetch: typeof fetch; calls: () => number } => {
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    throw new TypeError("fetch failed: ECONNRESET")
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, calls: () => calls }
}

describe("SubQ HTTP: transient network failures are retried", () => {
  test("status-0 transient failures are retryable; a missing key and a bad request are not", () => {
    expect(isRetryable(errorOf({ status: 0, code: "network_error" }))).toBe(true)
    expect(isRetryable(errorOf({ status: 0, code: "stream_truncated" }))).toBe(true)
    expect(isRetryable(errorOf({ status: 0, code: "stream_failed" }))).toBe(true)
    expect(isRetryable(errorOf({ status: 0, code: "timeout", retryable: true }))).toBe(true)
    // A timeout after bytes arrived would replay work already done.
    expect(isRetryable(errorOf({ status: 0, code: "timeout", retryable: false }))).toBe(false)
    expect(isRetryable(errorOf({ status: 0, code: "missing_api_key" }))).toBe(false)
    expect(isRetryable(errorOf({ status: 400, code: "validation_error" }))).toBe(false)
    expect(isRetryable(errorOf({ status: 429, code: "rate_limit_exceeded" }))).toBe(true)
    expect(isRetryable(errorOf({ status: 502, code: "upstream_error" }))).toBe(true)
  })

  test("a TCP reset once is retried exactly once and the next attempt succeeds", async () => {
    const delays: number[] = []
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) throw new TypeError("fetch failed: ECONNRESET")
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "back online" } }] }),
        { headers: { "content-type": "application/json" } },
      )
    }) as unknown as typeof fetch
    const model = makeSavant({
      apiKey: "test-key",
      fetch: fetchImpl,
      sleep: (ms) => Effect.sync(() => void delays.push(ms)),
    })

    const text = await Effect.runPromise(model.generate("hello"))

    expect(text).toBe("back online")
    expect(calls).toBe(2)
    expect(delays).toHaveLength(1)
  })

  test("a stream truncated once is retried and the next stream completes", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return calls === 1 ? truncatedStream() : completeStream("the whole answer")
    }) as unknown as typeof fetch
    const model = makeSavant({ apiKey: "test-key", fetch: fetchImpl, sleep: () => Effect.void })

    const text = await Effect.runPromise(model.generate("hello"))

    expect(text).toBe("the whole answer")
    expect(calls).toBe(2)
  })

  test("a persistent network failure stops at the attempt bound", async () => {
    const fake = resettingFetch()
    const model = makeSavant({
      apiKey: "test-key",
      fetch: fake.fetch,
      attempts: 2,
      sleep: () => Effect.void,
    })

    const error = await Effect.runPromise(Effect.flip(model.generate("hello")))

    expect(error.code).toBe("network_error")
    // The first attempt plus two retries, and no more.
    expect(fake.calls()).toBe(3)
  })

  test("a missing key fails immediately, with no request and no retry", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response("{}")
    }) as unknown as typeof fetch
    const delays: number[] = []
    const model = makeSavant({
      apiKey: "",
      fetch: fetchImpl,
      sleep: (ms) => Effect.sync(() => void delays.push(ms)),
    })

    const error = await Effect.runPromise(Effect.flip(model.generate("hello")))

    expect(error.code).toBe("missing_api_key")
    expect(calls).toBe(0)
    expect(delays).toHaveLength(0)
  })
})
