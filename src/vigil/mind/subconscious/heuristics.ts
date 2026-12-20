import { clamp, wordsOf } from "../../../shared/text"
import type { BreathPace } from "../rhythm/breathing"
import type { ReasoningEffort } from "../tick/ports"
import type {
  DecisionAnswer,
  DecisionQuestion,
  EpisodeToJudge,
  InputJudgment,
  LinkRelation,
} from "./types"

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
/** Maximum questions Snap accepts in one Decisions API call. */
export const MAX_SNAP_QUESTIONS = 256
/** One window of evidence must be this sure before the self-model is revised. */
export const SELF_DRIFT_THRESHOLD = 0.85
/** The same evidence corroborated across days keeps the older, lower bar. */
export const SELF_DRIFT_CORROBORATED_THRESHOLD = 0.7

export const NOVELTY_LEVELS = ["already heard", "familiar", "new detail", "new", "never seen"] as const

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

export const VALENCE_LEVELS = [
  "very negative",
  "negative",
  "neutral",
  "positive",
  "very positive",
] as const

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

export const inputQuestions: readonly DecisionQuestion[] = [
  {
    type: "predicate",
    name: "interrupt",
    instructions:
      "This input is worth interrupting what I am doing right now: it is addressed to me, urgent, or changes something I am in the middle of. Routine notices and idle chatter are not.",
    criteria: {
      true: "Urgent, directly addressed to Vigil, or meaningfully changes an active goal or belief",
      false: "Routine notice, idle echo, or low-salience note that can wait for the next beat",
    },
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

export const probabilityOf = (answers: readonly DecisionAnswer[], name: string): number | null => {
  for (const answer of answers) {
    if (answer.name !== name) continue
    return answer.type === "predicate" ? clamp(answer.probability, 0, 1) : null
  }
  return null
}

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

export const scoreOf = (answers: readonly DecisionAnswer[], name: string): number | null =>
  scoreAnswerOf(answers, name)?.score ?? null
