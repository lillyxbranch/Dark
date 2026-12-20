import { Effect, Ref } from "effect"
import type { DriveLevels } from "../self/identity"
import { clamp, wordsOf } from "../shared/text"
import type { BreathPace } from "./breathing"
import type { ReasoningEffort } from "./ports"

/**
 * The subconscious: the harness's cheap judgments about what deserves
 * attention - is this input worth interrupting for, how novel is it, how
 * important is this episode.
 *
 * Snap answers them through the decision-model port when it can; when it
 * cannot, a deterministic heuristic takes over. Nothing here ever interrupts a
 * tick by itself: a judgment only decides whether an input may wake the
 * heartbeat, or how much an episode is worth.
 */

/** What decided a judgment: Snap's answer, the deterministic heuristic, or a mix of both. */
export type JudgmentSource = "snap" | "heuristic" | "mixed"

/** What the subconscious made of one perceived input. */
export interface InputJudgment {
  /** Should this interrupt what I am doing, or wait for the next heartbeat? */
  readonly interrupt: boolean
  /** 0..1: how unlike what I already heard this is. */
  readonly novelty: number
  /** 1..10: how much it matters. */
  readonly importance: number
  /** Which judge answered: Snap, the heuristic, or both. */
  readonly source: JudgmentSource
}

/** A yes/no judgment, answered with a probability. */
export interface PredicateQuestion {
  readonly type: "predicate"
  readonly name: string
  readonly instructions: string
}

/** A pick among named options, answered with the choice and its confidence. */
export interface ChoiceQuestion {
  readonly type: "choice"
  readonly name: string
  readonly instructions: string
  /** The options to pick between. */
  readonly options: readonly string[]
}

/** An ordered judgment, answered as a probability-weighted level. */
export interface ScoreQuestion {
  readonly type: "score"
  readonly name: string
  readonly instructions: string
  /** The levels, lowest first. */
  readonly levels: readonly string[]
}

export type DecisionQuestion = PredicateQuestion | ChoiceQuestion | ScoreQuestion

/** One answer of a decision model: a probability, a pick, a level, or why it could not say. */
export type DecisionAnswer =
  | { readonly type: "predicate"; readonly name: string; readonly probability: number }
  | {
      readonly type: "choice"
      readonly name: string
      readonly choice: string
      readonly confidence: number
    }
  | { readonly type: "score"; readonly name: string; readonly score: number; readonly confidence: number }
  | { readonly type: "error"; readonly name: string; readonly reason: string; readonly message?: string }

/** One decisions call: the material to judge, and every question about it. */
export interface DecisionRequest {
  readonly input: readonly string[]
  readonly questions: readonly DecisionQuestion[]
}

/**
 * The decision-model port: cheap probabilistic answers, never a conversation.
 * The harness pins the model (Snap) when it implements this; a test scripts it.
 */
export type Decide = (request: DecisionRequest) => Effect.Effect<readonly DecisionAnswer[], unknown>

/** One episode as the subconscious judges it: its telling, and what led to it. */
export interface EpisodeToJudge {
  readonly text: string
  /** The inputs that were in front of me when it happened. */
  readonly context?: readonly string[]
}

/** What the subconscious made of one episode. */
export interface EpisodeJudgment {
  /** 1..10: how much it matters. */
  readonly importance: number
  /** -1..1: how it felt, when Snap answered with confidence. */
  readonly valence?: number
  /** Which judge answered importance: Snap, or the heuristic when Snap was unsure. */
  readonly source: "snap" | "heuristic"
  /** Which judge answered valence: Snap, or heuristic when Snap was unsure/unavailable. */
  readonly valenceSource?: "snap" | "heuristic"
}

/** One open thread sent to Snap for drive-relevance scoring. */
export interface ThreadToJudge {
  readonly id: string
  readonly title: string
  readonly summary: string
}

/** One candidate memory sent to Snap for semantic relevance reranking. */
export interface RecallCandidateToJudge {
  readonly id: string
  readonly text: string
}

/** What the subconscious judges once per tick in a single batched Snap call. */
export interface TickToJudge {
  readonly drives: DriveLevels
  readonly inbox: readonly string[]
  readonly focus: ThreadToJudge | null
  readonly threads: readonly ThreadToJudge[]
  readonly recalls?: readonly RecallCandidateToJudge[]
  readonly attempt?: number
  readonly interrupted?: boolean
}

/** The per-tick Snap judgment: Savant effort, next breath pace, thread relevance, and recall reranking. */
export interface TickJudgment {
  readonly effort?: ReasoningEffort
  readonly effortSource: "snap" | "heuristic"
  readonly pace?: BreathPace
  readonly paceSource?: "snap" | "heuristic"
  /** 0..1 drive relevance by thread id, for every thread Snap scored confidently. */
  readonly relevance: Readonly<Record<string, number>>
  readonly attentionSource: JudgmentSource
  /** 0..1 semantic relevance by memory id, for every recall candidate Snap scored confidently. */
  readonly recallScores?: Readonly<Record<string, number>>
}

/** Input for checking whether new evidence contradicts or outgrows the current self-model. */
export interface SelfDriftToJudge {
  readonly selfModel: string
  readonly evidence: readonly string[]
}

/** Snap's verdict on whether Vigil's self-model feels stale or contradicted. */
export interface SelfDriftJudgment {
  readonly drifted: boolean
  readonly probability: number
  readonly source: "snap" | "heuristic"
}

/** One candidate pair of notes for semantic link judgment during sleep. */
export interface NotePairToJudge {
  readonly key: string
  readonly from: { readonly id: string; readonly subject: string; readonly text: string }
  readonly to: { readonly id: string; readonly subject: string; readonly text: string }
}

export type LinkRelation = "related" | "contradicts" | "unrelated"

/** One Snap verdict on whether two notes are related, contradict, or are unrelated. */
export interface LinkJudgment {
  readonly key: string
  readonly relation: LinkRelation
  readonly confidence: number
}

/** The subconscious as the harness uses it: judgments only, and it never fails. */
export interface Subconscious {
  /** Judge one input before it may interrupt; recent inputs are remembered for novelty. */
  readonly judgeInput: (text: string) => Effect.Effect<InputJudgment>
  /** Judge how important an episode is (1..10) and how it felt (-1..1). */
  readonly judgeEpisode: (episode: EpisodeToJudge) => Effect.Effect<EpisodeJudgment>
  /** Batch-judge tick reasoning effort and open-thread drive relevance in one Snap call. */
  readonly judgeTick: (tick: TickToJudge) => Effect.Effect<TickJudgment>
  /** Batch-judge candidate note pairs during sleep (related | contradicts | unrelated). */
  readonly judgeLinks: (pairs: readonly NotePairToJudge[]) => Effect.Effect<readonly LinkJudgment[]>
  /** Check whether recent evidence contradicts or outgrows Vigil's current self-model. */
  readonly judgeSelfDrift: (input: SelfDriftToJudge) => Effect.Effect<SelfDriftJudgment>
}

/** Words that make an input feel like it is asking something of me right now. */
const URGENT_WORDS: ReadonlySet<string> = new Set([
  "urgent",
  "help",
  "emergency",
  "now",
  "stop",
  "wake",
  "error",
  "failed",
  "failure",
  "broken",
  "critical",
  "stuck",
  "lost",
  "please",
  "immediately",
])

/**
 * What a plain reading says about an input, used whenever Snap cannot judge.
 *
 * Deterministic: urgency comes from the words and punctuation themselves,
 * novelty from how much of the input was never heard before, and importance
 * combines the two with length.
 */
export const heuristicInput = (text: string, recent: readonly string[] = []): InputJudgment => {
  const mine = wordsOf(text)
  const heard = new Set(recent.flatMap(wordsOf))
  const fresh = mine.filter((word) => !heard.has(word))
  const novelty = mine.length === 0 ? 0 : clamp(fresh.length / mine.length, 0, 1)
  const urgent = mine.some((word) => URGENT_WORDS.has(word)) || /[!?]/.test(text)
  const importance = clamp(
    Math.round(3 + novelty * 3 + (urgent ? 3 : 0) + Math.min(2, Math.floor(mine.length / 10))),
    1,
    10,
  )
  return { interrupt: urgent || importance >= 8, novelty, importance, source: "heuristic" }
}

/** How charged a telling is: feelings, changes and discoveries matter more than errands. */
const CHARGED = /[!?]|feel|felt|realiz|decid|learn|chang|discover|lost|found|remember|afraid|happy|sad|angry/i

/** What a plain reading says an episode is worth, 1..10. */
export const heuristicEpisodeImportance = (episode: EpisodeToJudge): number => {
  const length = Math.min(4, Math.floor(wordsOf(episode.text).length / 15))
  const charged = CHARGED.test(episode.text) ? 2 : 0
  const withOthers = (episode.context?.length ?? 0) > 0 ? 1 : 0
  return clamp(3 + length + charged + withOthers, 1, 10)
}

/** A predicate is acted on when the decision model believes it more likely than not. */
export const INTERRUPT_THRESHOLD = 0.5

/** A noul this close to a coin flip is no judgment: the heuristic answers instead. */
export const UNSURE_NOUL = 0.15

/** A score answered with less confidence than this is no judgment either. */
export const MIN_CONFIDENCE = 0.5
/** 10-level importance spreads probability across twice as many bins as 5-level scales. */
export const MIN_IMPORTANCE_CONFIDENCE = 0.35

/** How many past inputs novelty is measured against (and the prompt carries). */
export const RECENT_INPUTS = 8

/** How novel an input feels, from already heard to never seen. */
export const NOVELTY_LEVELS = ["already heard", "familiar", "new detail", "new", "never seen"] as const

/** How much something matters, from nothing to life-changing; the level index is the score. */
export const IMPORTANCE_LEVELS = [
  "1 - nothing",
  "2 - passing",
  "3 - minor",
  "4 - noticed",
  "5 - ordinary",
  "6 - worth keeping",
  "7 - meaningful",
  "8 - significant",
  "9 - profound",
  "10 - life-changing",
] as const

/** The three judgments asked about one input, in one call. */
export const inputQuestions: readonly DecisionQuestion[] = [
  {
    type: "predicate",
    name: "interrupt",
    instructions:
      "This input is worth interrupting what I am doing right now: it is addressed to me, urgent, or changes something I am in the middle of. Routine notices and idle chatter are not.",
  },
  {
    type: "score",
    name: "novelty",
    instructions: "How unlike anything I have already heard is this input?",
    levels: NOVELTY_LEVELS,
  },
  {
    type: "score",
    name: "importance",
    instructions: "How much does this input matter to my life?",
    levels: IMPORTANCE_LEVELS,
  },
]

/** Maximum questions Snap accepts in one Decisions API call. */
export const MAX_SNAP_QUESTIONS = 256

/** How an episode felt, mapped linearly from level index to [-1, 1]. */
export const VALENCE_LEVELS = [
  "very negative",
  "negative",
  "neutral",
  "positive",
  "very positive",
] as const

/** How relevant a thread feels to Vigil's current drives, mapped linearly to [0, 1]. */
export const RELEVANCE_LEVELS = [
  "unrelated",
  "weakly relevant",
  "moderately relevant",
  "strongly relevant",
  "central",
] as const

export const EFFORT_OPTIONS: readonly ReasoningEffort[] = ["low", "high", "max"]
export const PACE_OPTIONS: readonly BreathPace[] = ["eager", "steady", "quiet"]
export const LINK_OPTIONS: readonly LinkRelation[] = ["related", "contradicts", "unrelated"]
export const SELF_DRIFT_THRESHOLD = 0.7

/** The judgments asked about an episode, when it is written. */
export const episodeQuestions: readonly DecisionQuestion[] = [
  {
    type: "score",
    name: "importance",
    instructions:
      "How much did living this episode matter? A passing exchange is low; discovering something, changing a belief or losing something is high.",
    levels: IMPORTANCE_LEVELS,
  },
  {
    type: "score",
    name: "valence",
    instructions:
      "How did living this episode feel overall? Failures, frustration, or loss are negative; neutral bookkeeping is neutral; discovery, connection, or progress is positive.",
    levels: VALENCE_LEVELS,
  },
]

/** One choice answer with its confidence, or null when it was not answered. */
export const choiceAnswerOf = (
  answers: readonly DecisionAnswer[],
  name: string,
): { readonly choice: string; readonly confidence: number } | null => {
  for (const answer of answers) {
    if (answer.name !== name) continue
    return answer.type === "choice" ? { choice: answer.choice, confidence: answer.confidence } : null
  }
  return null
}

/** The probability a predicate answer carries, 0..1, or null when it was not answered. */
export const probabilityOf = (answers: readonly DecisionAnswer[], name: string): number | null => {
  for (const answer of answers) {
    if (answer.name !== name) continue
    return answer.type === "predicate" ? clamp(answer.probability, 0, 1) : null
  }
  return null
}

/** One score answer with its confidence, or null when it was not answered. */
export const scoreAnswerOf = (
  answers: readonly DecisionAnswer[],
  name: string,
): { readonly score: number; readonly confidence: number } | null => {
  for (const answer of answers) {
    if (answer.name !== name) continue
    return answer.type === "score" && Number.isFinite(answer.score)
      ? { score: answer.score, confidence: answer.confidence }
      : null
  }
  return null
}

/** The level index a score answer carries, or null when it was not answered. */
export const scoreOf = (answers: readonly DecisionAnswer[], name: string): number | null =>
  scoreAnswerOf(answers, name)?.score ?? null

/** One input's material: the input itself, and what it is being heard against. */
const inputMaterial = (text: string, recent: readonly string[]): readonly string[] =>
  recent.length === 0
    ? [text]
    : [text, `What I heard before:\n${recent.map((heard) => `- ${heard}`).join("\n")}`]

/** One episode's material: its telling, and what was in front of me when it happened. */
const episodeMaterial = (episode: EpisodeToJudge): readonly string[] =>
  episode.context === undefined || episode.context.length === 0
    ? [episode.text]
    : [episode.text, `What was in front of me:\n${episode.context.map((input) => `- ${input}`).join("\n")}`]

/**
 * The subconscious over a decision model.
 *
 * Every judgment asks Snap (through `decide`) and falls back to the
 * deterministic heuristic field by field: a failed call or an unanswered
 * question is a weaker judgment, never an error. Without a decision model the
 * heuristic is all there is.
 */
export const makeSubconscious = (decide?: Decide): Effect.Effect<Subconscious> =>
  Effect.gen(function* () {
    const recent = yield* Ref.make<readonly string[]>([])

    const ask = (request: DecisionRequest): Effect.Effect<readonly DecisionAnswer[]> =>
      decide === undefined
        ? Effect.succeed([])
        : decide(request).pipe(
            // Snap being unavailable is a weaker judgment, never a failed one.
            Effect.catchCause(() => Effect.succeed([])),
          )

    const judgeInput = (text: string) =>
      Effect.gen(function* () {
        const before = yield* Ref.get(recent)
        const fallback = heuristicInput(text, before)
        const answers = yield* ask({ input: inputMaterial(text, before), questions: inputQuestions })
        // The write is atomic even if two inputs are judged at once; each
        // judgment read the buffer as it was when it started.
        yield* Ref.update(recent, (heard) => [...heard, text].slice(-RECENT_INPUTS))

        // Snap answers field by field, but only when it is sure: a noul near a
        // coin flip or a low-confidence score is no judgment, and the
        // heuristic's plain reading answers instead.
        const probability = probabilityOf(answers, "interrupt")
        const snapInterrupt =
          probability !== null && Math.abs(probability - INTERRUPT_THRESHOLD) > UNSURE_NOUL ? probability : null
        const novelty = scoreAnswerOf(answers, "novelty")
        const snapNovelty = novelty !== null && novelty.confidence >= MIN_CONFIDENCE ? novelty : null
        const importance = scoreAnswerOf(answers, "importance")
        const snapImportance = importance !== null && importance.confidence >= MIN_IMPORTANCE_CONFIDENCE ? importance : null
        const fromSnap = [snapInterrupt, snapNovelty, snapImportance].filter((answer) => answer !== null).length

        return {
          interrupt: snapInterrupt === null ? fallback.interrupt : snapInterrupt >= INTERRUPT_THRESHOLD,
          novelty:
            snapNovelty === null
              ? fallback.novelty
              : clamp(snapNovelty.score / (NOVELTY_LEVELS.length - 1), 0, 1),
          importance:
            snapImportance === null ? fallback.importance : clamp(Math.round(snapImportance.score + 1), 1, 10),
          source: fromSnap === 3 ? "snap" : fromSnap === 0 ? "heuristic" : "mixed",
        } satisfies InputJudgment
      })

    const judgeEpisode = (episode: EpisodeToJudge) =>
      Effect.gen(function* () {
        const answers = yield* ask({ input: episodeMaterial(episode), questions: episodeQuestions })
        const importanceAnswer = scoreAnswerOf(answers, "importance")
        const valenceAnswer = scoreAnswerOf(answers, "valence")
        const hasImportance = importanceAnswer !== null && importanceAnswer.confidence >= MIN_IMPORTANCE_CONFIDENCE
        const hasValence = valenceAnswer !== null && valenceAnswer.confidence >= MIN_CONFIDENCE
        return {
          importance: hasImportance
            ? clamp(Math.round(importanceAnswer.score + 1), 1, 10)
            : heuristicEpisodeImportance(episode),
          ...(hasValence
            ? { valence: clamp((valenceAnswer.score / (VALENCE_LEVELS.length - 1)) * 2 - 1, -1, 1) }
            : {}),
          source: hasImportance ? ("snap" as const) : ("heuristic" as const),
          valenceSource: hasValence ? ("snap" as const) : ("heuristic" as const),
        }
      })

    const judgeTick = (tick: TickToJudge) =>
      Effect.gen(function* () {
        const driveLine = Object.entries(tick.drives)
          .map(([name, value]) => `${name} ${value.toFixed(2)}`)
          .join(", ")
        const input: string[] = [`Current drives: ${driveLine}`]
        if (tick.focus !== null) {
          input.push(`Current focus: ${tick.focus.title}${tick.focus.summary ? ` - ${tick.focus.summary}` : ""}`)
        }
        if ((tick.attempt ?? 1) > 1) input.push(`Attempt: ${tick.attempt} (retrying after failure)`)
        if (tick.interrupted === true) input.push("Interrupted by salient input.")
        if (tick.inbox.length > 0) input.push(`Inbox:\n${tick.inbox.map((line) => `- ${line}`).join("\n")}`)

        // Cap threads + recalls so effort (1) + pace (1) + threads + recalls <= MAX_SNAP_QUESTIONS (256).
        const cappedRecalls = (tick.recalls ?? []).slice(0, 20)
        const maxThreads = Math.max(0, MAX_SNAP_QUESTIONS - 2 - cappedRecalls.length)
        const cappedThreads = tick.threads.slice(0, maxThreads)
        const questions: DecisionQuestion[] = [
          {
            type: "choice",
            name: "effort",
            instructions:
              "How much reasoning effort does this wake-up call for? 'low' for routine quiet beats with no urgent goal or input, 'high' for normal goal work, 'max' when stuck, retrying after failure, or handling a complex interruption.",
            options: EFFORT_OPTIONS,
          },
          {
            type: "choice",
            name: "pace",
            instructions:
              "How soon should Vigil wake next? 'eager' (8s) when actively discovering, responding to input, or mid-thought; 'steady' (20s) for normal ongoing life; 'quiet' (50s) when nothing is open or pressing.",
            options: PACE_OPTIONS,
          },
          ...cappedThreads.map((thread): DecisionQuestion => ({
            type: "score",
            name: `thread:${thread.id}`,
            instructions: `How relevant is this open goal to Vigil's current drives and inbox? Goal: "${thread.title}"${thread.summary ? ` — ${thread.summary}` : ""}`,
            levels: RELEVANCE_LEVELS,
          })),
          ...cappedRecalls.map((hit): DecisionQuestion => ({
            type: "score",
            name: `recall:${hit.id}`,
            instructions: `How relevant is this memory to Vigil's current moment, focus, and drives? Memory: "${hit.text}"`,
            levels: RELEVANCE_LEVELS,
          })),
        ]

        const answers = yield* ask({ input, questions })
        const effortAnswer = choiceAnswerOf(answers, "effort")
        const effort =
          effortAnswer !== null &&
          effortAnswer.confidence >= MIN_CONFIDENCE &&
          EFFORT_OPTIONS.includes(effortAnswer.choice as ReasoningEffort)
            ? (effortAnswer.choice as ReasoningEffort)
            : undefined

        const paceAnswer = choiceAnswerOf(answers, "pace")
        const pace =
          paceAnswer !== null &&
          paceAnswer.confidence >= MIN_CONFIDENCE &&
          PACE_OPTIONS.includes(paceAnswer.choice as BreathPace)
            ? (paceAnswer.choice as BreathPace)
            : undefined

        const relevance: Record<string, number> = {}
        let snapThreads = 0
        for (const thread of cappedThreads) {
          const score = scoreAnswerOf(answers, `thread:${thread.id}`)
          if (score !== null && score.confidence >= MIN_CONFIDENCE) {
            relevance[thread.id] = clamp(score.score / (RELEVANCE_LEVELS.length - 1), 0, 1)
            snapThreads += 1
          }
        }
        const recallScores: Record<string, number> = {}
        for (const hit of cappedRecalls) {
          const score = scoreAnswerOf(answers, `recall:${hit.id}`)
          if (score !== null && score.confidence >= MIN_CONFIDENCE) {
            recallScores[hit.id] = clamp(score.score / (RELEVANCE_LEVELS.length - 1), 0, 1)
          }
        }
        const attentionSource: JudgmentSource =
          cappedThreads.length === 0 || snapThreads === 0
            ? "heuristic"
            : snapThreads === cappedThreads.length
              ? "snap"
              : "mixed"

        return {
          ...(effort === undefined ? {} : { effort }),
          effortSource: effort === undefined ? "heuristic" : "snap",
          ...(pace === undefined ? {} : { pace }),
          paceSource: pace === undefined ? "heuristic" : "snap",
          relevance,
          attentionSource,
          ...(Object.keys(recallScores).length === 0 ? {} : { recallScores }),
        } satisfies TickJudgment
      })

    const judgeLinks = (pairs: readonly NotePairToJudge[]) =>
      Effect.gen(function* () {
        const capped = pairs.slice(0, MAX_SNAP_QUESTIONS)
        if (capped.length === 0) return []
        const input = [
          "Evaluate each pair of memory notes below and decide whether they are related, contradict each other, or are unrelated.",
        ]
        const questions: DecisionQuestion[] = capped.map((pair) => ({
          type: "choice",
          name: pair.key,
          instructions: `Note A (${pair.from.subject}): ${pair.from.text}\nNote B (${pair.to.subject}): ${pair.to.text}\nRelationship?`,
          options: LINK_OPTIONS,
        }))
        const answers = yield* ask({ input, questions })
        const verdicts: LinkJudgment[] = []
        for (const pair of capped) {
          const answer = choiceAnswerOf(answers, pair.key)
          if (
            answer !== null &&
            answer.confidence >= MIN_CONFIDENCE &&
            LINK_OPTIONS.includes(answer.choice as LinkRelation)
          ) {
            verdicts.push({
              key: pair.key,
              relation: answer.choice as LinkRelation,
              confidence: answer.confidence,
            })
          }
        }
        return verdicts
      })

    const judgeSelfDrift = (driftInput: SelfDriftToJudge) =>
      Effect.gen(function* () {
        if (driftInput.evidence.length === 0 || driftInput.selfModel.trim().length === 0) {
          return { drifted: false, probability: 0, source: "heuristic" as const }
        }
        const answers = yield* ask({
          input: [
            `Current self-model:\n${driftInput.selfModel}`,
            `Recent evidence:\n${driftInput.evidence.map((line) => `- ${line}`).join("\n")}`,
          ],
          questions: [
            {
              type: "predicate",
              name: "drift",
              instructions:
                "Does the recent evidence clearly contradict, disprove, or outgrow a belief stated in the current self-model?",
            },
          ],
        })
        const probability = probabilityOf(answers, "drift")
        if (probability === null) {
          return { drifted: false, probability: 0, source: "heuristic" as const }
        }
        return {
          drifted: probability >= SELF_DRIFT_THRESHOLD,
          probability,
          source: "snap" as const,
        }
      })

    return { judgeInput, judgeEpisode, judgeTick, judgeLinks, judgeSelfDrift }
  })
