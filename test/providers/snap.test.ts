import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { DecisionRequest } from "../../src/vigil/mind/subconscious"
import { makeSnap } from "../../src/providers/subq/snap"

interface Recorded {
  readonly url: string
  readonly body: Record<string, unknown>
}

const fakeFetch = (...responses: readonly Response[]) => {
  const calls: Recorded[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> })
    const next = responses[calls.length - 1]
    if (next === undefined) throw new Error(`unscripted request ${calls.length}`)
    return next
  }) as unknown as typeof fetch
  return { fetch: fetchImpl, calls }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

const request: DecisionRequest = {
  input: ["Patient with asthma", "Short of breath since breakfast."],
  questions: [
    { type: "predicate", name: "escalate", instructions: "Should a nurse see this today?" },
    {
      type: "score",
      name: "acuity",
      instructions: "How soon should someone respond?",
      levels: ["Within a week", "Within a day", "Within an hour"],
    },
  ],
}

const answers = {
  model: "subq-snap-1.3",
  answers: {
    escalate: { type: "noul", noul: 0.92 },
    acuity: {
      type: "score",
      score: 1.86,
      legend: { "0": "Within a week", "1": "Within a day", "2": "Within an hour" },
      probabilities: { "0": 0, "1": 0.13, "2": 0.87 },
      confidence: 0.79,
    },
  },
  usage: { input_tokens: 477, output_tokens: 0 },
}

describe("snap: the subconscious's Decisions client", () => {
  test("the request is a state and questions keyed by name, noul for a predicate and criteria for a score", async () => {
    const { fetch, calls } = fakeFetch(json(answers))
    const decide = makeSnap({ apiKey: "test-key", fetch })

    await Effect.runPromise(decide(request))

    const [sent] = calls
    expect(sent?.url).toBe("https://api.subq.ai/v1/systemone")
    expect(sent?.body.model).toBe("subq-snap-1.3")
    expect(sent?.body.state).toEqual(["Patient with asthma", "Short of breath since breakfast."])
    expect(sent?.body.questions).toEqual({
      escalate: { type: "noul", instructions: "Should a nurse see this today?" },
      acuity: {
        type: "score",
        instructions: "How soon should someone respond?",
        criteria: ["Within a week", "Within a day", "Within an hour"],
      },
    })
  })

  test("answers are read back by name: a noul as a probability, a score with its confidence", async () => {
    const decide = makeSnap({ apiKey: "test-key", fetch: fakeFetch(json(answers)).fetch })

    const read = await Effect.runPromise(decide(request))

    expect(read).toEqual([
      { type: "predicate", name: "escalate", probability: 0.92 },
      {
        type: "score",
        name: "acuity",
        score: 1.86,
        confidence: 0.79,
        probabilities: { "0": 0, "1": 0.13, "2": 0.87 },
      },
    ])
  })

  test("a choice question lists its options, and a choice answer carries the pick", async () => {
    const { fetch, calls } = fakeFetch(
      json({ answers: { route: { type: "choice", choice: "nurse", probabilities: { nurse: 1 }, confidence: 0.9 } } }),
    )
    const decide = makeSnap({ apiKey: "test-key", fetch })

    const read = await Effect.runPromise(
      decide({
        input: ["a knock"],
        questions: [
          { type: "choice", name: "route", instructions: "Who should see this?", options: ["nurse", "desk"] },
        ],
      }),
    )

    expect(calls[0]?.body.questions).toEqual({
      route: { type: "choice", instructions: "Who should see this?", criteria: { nurse: null, desk: null } },
    })
    expect(read).toEqual([
      { type: "choice", name: "route", choice: "nurse", confidence: 0.9, probabilities: { nurse: 1 } },
    ])
  })

  test("predicate criteria and choice option descriptions are forwarded to System One", async () => {
    const { fetch, calls } = fakeFetch(
      json({
        answers: {
          urgent: { type: "noul", noul: 0.85 },
          pace: { type: "choice", choice: "eager", confidence: 0.9, probabilities: { eager: 0.9, quiet: 0.1 } },
        },
      }),
    )
    const decide = makeSnap({ apiKey: "test-key", fetch })

    await Effect.runPromise(
      decide({
        input: ["fresh event"],
        questions: [
          {
            type: "predicate",
            name: "urgent",
            instructions: "Urgent?",
            criteria: { true: "Needs attention now", false: "Can wait" },
          },
          {
            type: "choice",
            name: "pace",
            instructions: "Next pace?",
            options: ["eager", "quiet"],
            optionDescriptions: { eager: "Wake soon", quiet: "Rest longer" },
          },
        ],
      }),
    )

    expect(calls[0]?.body.state).toBe("fresh event")
    expect(calls[0]?.body.questions).toEqual({
      urgent: {
        type: "noul",
        instructions: "Urgent?",
        criteria: { true: "Needs attention now", false: "Can wait" },
      },
      pace: {
        type: "choice",
        instructions: "Next pace?",
        criteria: { eager: "Wake soon", quiet: "Rest longer" },
      },
    })
  })

  test("an unreadable choice is no answer, and an error answer keeps its reason", async () => {
    const decide = makeSnap({
      apiKey: "test-key",
      fetch: fakeFetch(
        json({
          answers: {
            escalate: { type: "choice", choice: "nurse", probabilities: { nurse: 1 }, confidence: 1 },
            acuity: { type: "error", reason: "could_not_decide", message: "too vague" },
          },
        }),
      ).fetch,
    })

    const read = await Effect.runPromise(decide(request))

    expect(read).toEqual([
      { type: "choice", name: "escalate", choice: "nurse", confidence: 1, probabilities: { nurse: 1 } },
      { type: "error", name: "acuity", reason: "could_not_decide", message: "too vague" },
    ])
  })

  test("a 422 is surfaced with the API's detail error type and message", async () => {
    const { fetch, calls } = fakeFetch(
      json(
        { detail: { error_type: "validation_error", message: "questions: must be object" } },
        422,
      ),
    )
    const decide = makeSnap({ apiKey: "test-key", fetch })

    const error = await Effect.runPromise(Effect.flip(decide(request)))

    expect(error).toMatchObject({
      status: 422,
      code: "validation_error",
      message: "questions: must be object",
    })
    expect(calls).toHaveLength(1)
  })

  test("a 429 waits what Retry-After says and then succeeds", async () => {
    const delays: number[] = []
    const decide = makeSnap({
      apiKey: "test-key",
      fetch: fakeFetch(
        json({ detail: { error_type: "rate_limit_exceeded", message: "slow down" } }, 429, {
          "retry-after": "3",
        }),
        json(answers),
      ).fetch,
      sleep: (ms) => Effect.sync(() => void delays.push(ms)),
    })

    await Effect.runPromise(decide(request))

    expect(delays).toEqual([3_000])
  })

  test("every request carries a few tracing facts, never content", async () => {
    const { fetch, calls } = fakeFetch(json(answers))
    const decide = makeSnap({
      apiKey: "test-key",
      fetch,
      metadata: () => ({ room: "room-01", tick: 4, boot: 1 }),
    })

    await Effect.runPromise(decide(request))

    expect(calls[0]?.body.metadata).toEqual({ room: "room-01", tick: "4", boot: "1" })
  })

  test("no API key is a clear failure before any request is made", async () => {
    let asked = 0
    const decide = makeSnap({
      apiKey: "",
      fetch: (async () => {
        asked += 1
        return json(answers)
      }) as unknown as typeof fetch,
    })

    const error = await Effect.runPromise(Effect.flip(decide(request)))

    expect(String(error)).toContain("SUBQ_API_KEY_ALT")
    expect(asked).toBe(0)
  })
})
