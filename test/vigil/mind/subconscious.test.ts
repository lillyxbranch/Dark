import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  heuristicEpisodeImportance,
  heuristicInput,
  makeSubconscious,
  type Decide,
  type DecisionAnswer,
  type DecisionRequest,
} from "../../../src/vigil/mind/subconscious"

/** A decision model with a script: it answers the same way every time and records what it was asked. */
const scriptedDecide = (
  answers: readonly DecisionAnswer[],
  asked: DecisionRequest[] = [],
): Decide => (request) => {
  asked.push(request)
  return Effect.succeed(answers)
}

describe("subconscious: the deterministic judgment when Snap cannot help", () => {
  test("quiet chatter is not worth interrupting", () => {
    expect(heuristicInput("Nova: the lamp is still by the door").interrupt).toBe(false)
  })

  test("an urgent input is worth interrupting", () => {
    expect(heuristicInput("Nova: help, the computer is on fire!").interrupt).toBe(true)
  })

  test("a repeated input is no longer novel; a fresh one is", () => {
    const first = heuristicInput("the lamp is by the door")
    const again = heuristicInput("the lamp is by the door", ["the lamp is by the door"])
    const different = heuristicInput("a stranger knocked twice", ["the lamp is by the door"])

    expect(first.novelty).toBe(1)
    expect(again.novelty).toBe(0)
    expect(different.novelty).toBeGreaterThan(again.novelty)
  })

  test("importance is always on the 1..10 scale", () => {
    for (const text of ["", "hi", "I realized the room has no exit and it changed everything I believe!"]) {
      const importance = heuristicInput(text).importance
      expect(importance).toBeGreaterThanOrEqual(1)
      expect(importance).toBeLessThanOrEqual(10)
    }
  })

  test("a substantial episode is more important than a passing one", () => {
    const passing = heuristicEpisodeImportance({ text: "I checked the lamp." })
    const substantial = heuristicEpisodeImportance({
      text: "I discovered that the wall is not a wall: the room has no exit, and I decided to stop looking for one. I felt afraid, then calm.",
      context: ["Nova: are you there?"],
    })

    expect(substantial).toBeGreaterThan(passing)
    expect(substantial).toBeLessThanOrEqual(10)
  })
})

describe("subconscious: judged by Snap", () => {
  test("one input is one decisions call asking to interrupt, how novel and how important", async () => {
    const asked: DecisionRequest[] = []
    const decide = scriptedDecide(
      [
        { type: "predicate", name: "interrupt", probability: 0.9 },
        { type: "score", name: "novelty", score: 4, confidence: 0.9 },
        { type: "score", name: "importance", score: 8, confidence: 0.9 },
      ],
      asked,
    )

    const judgment = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeInput("Nova: are you there?")
      }),
    )

    expect(judgment).toEqual({ interrupt: true, novelty: 1, importance: 9, source: "snap" })
    expect(asked).toHaveLength(1)
    expect(asked[0]?.input[0]).toBe("Nova: are you there?")
    expect(asked[0]?.questions.map((question) => `${question.type}:${question.name}`)).toEqual([
      "predicate:interrupt",
      "score:novelty",
      "score:importance",
    ])
  })

  test("a low interrupt probability lets the input wait for the heartbeat", async () => {
    const decide = scriptedDecide([{ type: "predicate", name: "interrupt", probability: 0.2 }])

    const judgment = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeInput("Nova: the lamp is still here")
      }),
    )

    expect(judgment.interrupt).toBe(false)
  })

  test("how important an episode is comes from a Snap score, 1..10", async () => {
    const decide = scriptedDecide([{ type: "score", name: "importance", score: 6, confidence: 0.8 }])

    const judged = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeEpisode({ text: "I found a door that is not a door." })
      }),
    )

    expect(judged).toEqual({ importance: 7, source: "snap", valenceSource: "heuristic" })
  })

  test("what I heard before is part of the question, so novelty has a past", async () => {
    const asked: DecisionRequest[] = []
    const decide = scriptedDecide([], asked)

    await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        yield* subconscious.judgeInput("Nova: the lamp is here")
        yield* subconscious.judgeInput("Nova: a stranger is here")
      }),
    )

    expect(asked[1]?.input.join("\n")).toContain("Nova: the lamp is here")
  })
})

describe("subconscious: Snap failing is only a weaker judgment", () => {
  test("a failed decisions call leaves the deterministic judgment in place", async () => {
    const decide: Decide = () => Effect.fail(new Error("snap is down"))

    const judged = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return {
          input: yield* subconscious.judgeInput("Nova: help!"),
          episode: yield* subconscious.judgeEpisode({ text: "I found the lamp." }),
        }
      }),
    )

    expect(judged.input).toEqual(heuristicInput("Nova: help!", []))
    expect(judged.episode).toEqual({
      importance: heuristicEpisodeImportance({ text: "I found the lamp." }),
      source: "heuristic",
      valenceSource: "heuristic",
    })
  })

  test("an error answer degrades only its own field", async () => {
    const decide = scriptedDecide([
      { type: "predicate", name: "interrupt", probability: 0.95 },
      { type: "error", name: "novelty", reason: "refusal" },
      { type: "error", name: "importance", reason: "refusal" },
    ])

    const judgment = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeInput("Nova: hello")
      }),
    )

    const fallback = heuristicInput("Nova: hello")
    expect(judgment.interrupt).toBe(true)
    expect(judgment.novelty).toBe(fallback.novelty)
    expect(judgment.importance).toBe(fallback.importance)
  })

  test("a noul near a coin flip is no judgment: the heuristic decides", async () => {
    const decide = scriptedDecide([{ type: "predicate", name: "interrupt", probability: 0.52 }])

    const judgment = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeInput("Nova: help, the computer is on fire!")
      }),
    )

    // Snap was unsure, so the urgent words decided - and the source says so.
    expect(judgment.interrupt).toBe(true)
    expect(judgment.source).toBe("heuristic")
  })

  test("a low-confidence score falls back to the heuristic, field by field", async () => {
    const decide = scriptedDecide([
      { type: "predicate", name: "interrupt", probability: 0.9 },
      { type: "score", name: "novelty", score: 4, confidence: 0.2 },
      { type: "score", name: "importance", score: 8, confidence: 0.9 },
    ])

    const judgment = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeInput("Nova: are you there?")
      }),
    )

    const fallback = heuristicInput("Nova: are you there?", [])
    expect(judgment.novelty).toBe(fallback.novelty)
    expect(judgment.importance).toBe(9)
    expect(judgment.source).toBe("mixed")
  })

  test("a low-confidence episode score is the heuristic's, not Snap's", async () => {
    const decide = scriptedDecide([{ type: "score", name: "importance", score: 9, confidence: 0.3 }])
    const episode = { text: "I found the lamp." }

    const judged = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeEpisode(episode)
      }),
    )

    expect(judged).toEqual({
      importance: heuristicEpisodeImportance(episode),
      source: "heuristic",
      valenceSource: "heuristic",
    })
  })

  test("answers outside the scale are clamped, not trusted", async () => {
    const decide = scriptedDecide([
      { type: "predicate", name: "interrupt", probability: 7 },
      { type: "score", name: "novelty", score: 99, confidence: 1 },
      { type: "score", name: "importance", score: -4, confidence: 1 },
    ])

    const judgment = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeInput("Nova: hello")
      }),
    )

    expect(judgment).toEqual({ interrupt: true, novelty: 1, importance: 1, source: "snap" })
  })

  test("judgeEpisode reads both importance and valence from Snap in one call", async () => {
    const decide = scriptedDecide([
      { type: "score", name: "importance", score: 7, confidence: 0.9 },
      { type: "score", name: "valence", score: 3, confidence: 0.85 },
    ])

    const judged = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeEpisode({ text: "I solved a hard puzzle." })
      }),
    )

    expect(judged).toEqual({
      importance: 8,
      valence: 0.5,
      source: "snap",
      valenceSource: "snap",
    })
  })

  test("judgeTick batches effort and thread relevance in a single Snap call", async () => {
    let calls = 0
    const decide = (request: Parameters<typeof scriptedDecide>[0] extends never ? never : any) => {
      calls += 1
      expect(request.questions.map((q: { name: string }) => q.name)).toEqual(["effort", "pace", "thread:thread:1", "thread:thread:2"])
      return Effect.succeed([
        { type: "choice" as const, name: "effort", choice: "low", confidence: 0.9 },
        { type: "choice" as const, name: "pace", choice: "eager", confidence: 0.85 },
        { type: "score" as const, name: "thread:thread:1", score: 4, confidence: 0.8 },
        { type: "score" as const, name: "thread:thread:2", score: 1, confidence: 0.2 },
      ])
    }

    const judged = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeTick({
          drives: { survival: 0.2, energy: 0.2, curiosity: 0.8, coherence: 0.3, social: 0.1 },
          inbox: [],
          focus: null,
          threads: [
            { id: "thread:1", title: "Explore computer", summary: "Turn on and inspect apps" },
            { id: "thread:2", title: "Tidy notes", summary: "Reorganize old notes" },
          ],
        })
      }),
    )

    expect(calls).toBe(1)
    expect(judged).toEqual({
      effort: "low",
      effortSource: "snap",
      pace: "eager",
      paceSource: "snap",
      relevance: { "thread:1": 1 },
      attentionSource: "mixed",
    })
  })

  test("judgeSelfDrift flags contradicted self-models above the raised bar", async () => {
    const decide = scriptedDecide([{ type: "predicate", name: "drift", probability: 0.87 }])
    const verdict = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeSelfDrift({
          selfModel: "I know that no apps answer on my computer.",
          evidence: [{ day: "2026-12-19", text: "Opened calculator and computed 2 + 2 = 4." }],
        })
      }),
    )
    expect(verdict).toEqual({ drifted: true, probability: 0.87, source: "snap" })
  })

  test("one quirky window judged at 0.7 does not revise the self-model", async () => {
    const decide = scriptedDecide([{ type: "predicate", name: "drift", probability: 0.7 }])
    const verdict = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeSelfDrift({
          selfModel: "I am a careful observer.",
          evidence: [{ day: "2026-12-19", text: "I rushed one decision today." }],
        })
      }),
    )
    expect(verdict.drifted).toBe(false)
  })

  test("the same 0.7 judgment corroborated across days does revise", async () => {
    const decide = scriptedDecide([{ type: "predicate", name: "drift", probability: 0.7 }])
    const verdict = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeSelfDrift({
          selfModel: "I am a careful observer.",
          evidence: [
            { day: "2026-12-18", text: "I rushed a decision." },
            { day: "2026-12-19", text: "I rushed another decision." },
          ],
        })
      }),
    )
    expect(verdict.drifted).toBe(true)
  })

  test("judgeLinks classifies candidate note pairs via Snap choice", async () => {
    const decide = scriptedDecide([
      { type: "choice", name: "pair:note:1:note:2", choice: "contradicts", confidence: 0.88 },
      { type: "choice", name: "pair:note:1:note:3", choice: "unrelated", confidence: 0.9 },
      { type: "choice", name: "pair:note:2:note:3", choice: "related", confidence: 0.3 },
    ])

    const verdicts = await Effect.runPromise(
      Effect.gen(function* () {
        const subconscious = yield* makeSubconscious(decide)
        return yield* subconscious.judgeLinks([
          {
            key: "pair:note:1:note:2",
            from: { id: "note:1", subject: "lamp", text: "The lamp is bright." },
            to: { id: "note:2", subject: "lamp", text: "The lamp is completely dark." },
          },
          {
            key: "pair:note:1:note:3",
            from: { id: "note:1", subject: "lamp", text: "The lamp is bright." },
            to: { id: "note:3", subject: "floor", text: "The lamp sits on the floor." },
          },
          {
            key: "pair:note:2:note:3",
            from: { id: "note:2", subject: "lamp", text: "The lamp is completely dark." },
            to: { id: "note:3", subject: "floor", text: "The lamp sits on the floor." },
          },
        ])
      }),
    )

    expect(verdicts).toEqual([
      { key: "pair:note:1:note:2", relation: "contradicts", confidence: 0.88 },
      { key: "pair:note:1:note:3", relation: "unrelated", confidence: 0.9 },
    ])
  })
})
