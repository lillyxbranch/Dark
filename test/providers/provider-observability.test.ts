import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeEventLog } from "../../src/dark/logging/event-log"
import type { VigilEvent } from "../../src/dark/logging/event"
import { makeSavant } from "../../src/providers/subq/savant"
import { makeSnap } from "../../src/providers/subq/snap"
import type { ProviderCall } from "../../src/providers/subq/http"
import type { DecisionRequest } from "../../src/vigil/mind/subconscious"
import { memorySink } from "../support/sinks"

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })

/**
 * The real event log over memory sinks, and the observer that feeds it: what
 * a room does with a provider call. Every logged event is read back as JSON.
 */
const observed = () => {
  const jsonl = memorySink()
  const log = makeEventLog({ jsonl, tail: memorySink(), now: () => new Date(0) })
  const observer = (call: ProviderCall): void =>
    log.emit({ type: "provider.call", source: "vigil", data: { ...call } })
  const events = (): VigilEvent[] =>
    jsonl
      .lines()
      .map((line) => JSON.parse(line) as VigilEvent)
      .filter((event) => event.type === "provider.call")
  return { observer, events }
}

describe("provider calls are observable", () => {
  test("a failed attempt and its retry are two events with increasing attempts; the second carries usage", async () => {
    const seen = observed()
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) return json({ error: { code: "upstream_error", message: "backend" } }, 503)
      return json({
        choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          completion_tokens_details: { reasoning_tokens: 5 },
          prompt_tokens_details: { cached_tokens: 80 },
        },
      })
    }) as unknown as typeof fetch

    const model = makeSavant({
      apiKey: "test-key",
      fetch: fetchImpl,
      sleep: () => Effect.void,
      onProviderCall: seen.observer,
    })
    await Effect.runPromise(model.generate("hello"))

    const events = seen.events()
    expect(events).toHaveLength(2)
    expect(events[0]?.data).toMatchObject({
      model: "subq-savant-1.4",
      role: "generate",
      attempt: 1,
      status: 503,
      code: "upstream_error",
    })
    expect(events[1]?.data).toMatchObject({
      model: "subq-savant-1.4",
      role: "generate",
      attempt: 2,
      status: 200,
      code: "ok",
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 5,
      cachedTokens: 80,
    })
    // Latency is measured on every attempt; a failure spent no tokens and has no price.
    for (const event of events) {
      expect(typeof event.data.ttfbMs).toBe("number")
      expect(typeof event.data.totalMs).toBe("number")
      expect(event.data.usd).toBeUndefined()
    }
    expect(events[0]?.data.inputTokens).toBeUndefined()
  })

  test("Snap's decisions are provider.call events too, with their own role", async () => {
    const seen = observed()
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      if (calls === 1) return json({ detail: { error_type: "rate_limit_exceeded", message: "slow" } }, 429)
      return json({ answers: { sleep: { type: "noul", noul: 0.9 } } })
    }) as unknown as typeof fetch

    const request: DecisionRequest = {
      input: ["It is late."],
      questions: [{ type: "predicate", name: "sleep", instructions: "Should I sleep?" }],
    }
    const decide = makeSnap({
      apiKey: "test-key",
      fetch: fetchImpl,
      sleep: () => Effect.void,
      onProviderCall: seen.observer,
    })
    await Effect.runPromise(decide(request))

    const events = seen.events()
    expect(events).toHaveLength(2)
    expect(events[0]?.data).toMatchObject({ role: "snap", attempt: 1, status: 429, code: "rate_limit_exceeded" })
    expect(events[1]?.data).toMatchObject({ role: "snap", attempt: 2, status: 200, code: "ok" })
  })
})
