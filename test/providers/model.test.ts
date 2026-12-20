import { describe, expect, test } from "bun:test"
import { reasoningEffortFor } from "../../src/vigil/mind/tick/tick"
import type { Thread } from "../../src/vigil/mind/memory/store/memory"
import {
  SAVANT_MODEL,
  SNAP_MODEL,
  SUBQ_API_KEY_ENV,
  SUBQ_BASE_URL,
  subqApiKey,
} from "../../src/providers/subq/config"

const thread = (overrides: Partial<Thread> = {}): Thread => ({
  id: "thread:1",
  type: "thread",
  title: "watch the door",
  status: "open",
  summary: "",
  createdAt: "2026-12-19T12:00:00.000Z",
  lastTouched: "2026-12-19T12:00:00.000Z",
  ...overrides,
})

describe("models: Vigil's mind is pinned in harness code", () => {
  test("SubQ's models and endpoint are code constants, never configuration", () => {
    expect(SAVANT_MODEL).toBe("subq-savant-1.4")
    expect(SNAP_MODEL).toBe("subq-snap-1.3")
    expect(SUBQ_BASE_URL).toBe("https://api.subq.ai/v1")
    expect(SUBQ_API_KEY_ENV).toBe("SUBQ_API_KEY_ALT")
  })

  test("the API key comes from the environment, and an empty one is no key", () => {
    expect(subqApiKey("sk-live")).toBe("sk-live")
    expect(subqApiKey("")).toBeUndefined()
  })
})

describe("reasoning effort: the harness asks for what the tick deserves", () => {
  test("a routine beat with nothing to attend to asks for little", () => {
    expect(reasoningEffortFor({ focus: null })).toBe("low")
  })

  test("a thread that holds me asks for ordinary effort", () => {
    expect(reasoningEffortFor({ focus: thread() })).toBe("high")
  })

  test("a retried tick asks for the most: the same work already failed", () => {
    expect(reasoningEffortFor({ focus: thread(), attempt: 2 })).toBe("max")
    expect(reasoningEffortFor({ focus: null, attempt: 3 })).toBe("max")
  })

  test("something cutting in asks for the most: it was not accounted for", () => {
    expect(reasoningEffortFor({ focus: null, interrupted: true })).toBe("max")
  })
})
