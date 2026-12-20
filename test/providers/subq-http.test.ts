import { describe, expect, test } from "bun:test"
import { estimateUsd } from "../../src/providers/subq/config"
import { parseRetryAfter, retryDelayMs, SubqError } from "../../src/providers/subq/http"

describe("SubQ HTTP: reading the API's retry instructions", () => {
  test("Retry-After is seconds or an HTTP date, and garbage is no instruction", () => {
    expect(parseRetryAfter("2")).toBe(2_000)
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6_000)
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter("")).toBeUndefined()
    expect(parseRetryAfter("soon")).toBeUndefined()
  })

  test("Retry-After wins over backoff; backoff grows and jitters within its cap", () => {
    const rateLimited = new SubqError({
      status: 429,
      code: "rate_limit_exceeded",
      message: "slow down",
      retryAfterMs: 7_000,
    })
    expect(retryDelayMs(rateLimited, 1, { random: () => 0 })).toBe(7_000)

    const serverError = new SubqError({ status: 502, code: "upstream_error", message: "backend" })
    expect(retryDelayMs(serverError, 1, { random: () => 0, baseDelayMs: 1_000 })).toBe(500)
    expect(retryDelayMs(serverError, 2, { random: () => 1, baseDelayMs: 1_000 })).toBe(2_000)
  })

  test("a USD estimate needs a known price: cached input is billed cheaper", () => {
    const prices = { "model-a": { input: 3, output: 15, cached: 0.3 } }
    // 200 fresh input at $3, 800 cached at $0.30, 500 output at $15, per million.
    expect(estimateUsd("model-a", { input: 1_000, output: 500, cached: 800 }, prices)).toBeCloseTo(0.00834, 10)
    expect(estimateUsd("model-unknown", { input: 1_000, output: 500 })).toBeUndefined()
  })
})
