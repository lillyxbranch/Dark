import { Effect, Ref } from "effect"
import { clamp, wordsOf } from "../shared/text"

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
  /** Which judge answered: Snap, or the heuristic when Snap was unsure. */
  readonly source: "snap" | "heuristic"
}

/** The subconscious as the harness uses it: judgments only, and it never fails. */
export interface Subconscious {
  /** Judge one input before it may interrupt; recent inputs are remembered for novelty. */
  readonly judgeInput: (text: string) => Effect.Effect<InputJudgment>
  /** Judge how important an episode is, 1..10. */
  readonly judgeEpisode: (episode: EpisodeToJudge) => Effect.Effect<EpisodeJudgment>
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

/** The one judgment asked about an episode, when it is written. */
export const episodeQuestions: readonly DecisionQuestion[] = [
  {
    type: "score",
    name: "importance",
    instructions:
      "How much did living this episode matter? A passing exchange is low; discovering something, changing a belief or losing something is high.",
    levels: IMPORTANCE_LEVELS,
  },
]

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
        const snapImportance = importance !== null && importance.confidence >= MIN_CONFIDENCE ? importance : null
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
        const answer = scoreAnswerOf(answers, "importance")
        return answer === null || answer.confidence < MIN_CONFIDENCE
          ? { importance: heuristicEpisodeImportance(episode), source: "heuristic" as const }
          : { importance: clamp(Math.round(answer.score + 1), 1, 10), source: "snap" as const }
      })

    return { judgeInput, judgeEpisode }
  })
