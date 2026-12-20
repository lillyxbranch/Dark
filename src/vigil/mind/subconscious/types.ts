import type { Effect } from "effect"
import type { DriveLevels } from "../identity/card"
import type { BreathPace } from "../rhythm/breathing"
import type { ReasoningEffort } from "../tick/ports"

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
  /** Optional true/false descriptions passed to SubQ System One for sharper calibration. */
  readonly criteria?: { readonly true: string; readonly false: string }
}

/** A pick among named options, answered with the choice, confidence, and calibrated probabilities. */
export interface ChoiceQuestion {
  readonly type: "choice"
  readonly name: string
  readonly instructions: string
  /** The options to pick between. */
  readonly options: readonly string[]
  /** Optional per-option descriptions sent in SubQ System One `criteria`. */
  readonly optionDescriptions?: Readonly<Record<string, string | null>>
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
      readonly probabilities?: Readonly<Record<string, number>>
    }
  | {
      readonly type: "score"
      readonly name: string
      readonly score: number
      readonly confidence: number
      readonly probabilities?: Readonly<Record<string, number>>
    }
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

/** One piece of recent evidence, and the day it was lived: corroboration needs both. */
export interface SelfDriftEvidence {
  readonly day: string
  readonly text: string
}

/** Input for checking whether new evidence contradicts or outgrows the current self-model. */
export interface SelfDriftToJudge {
  readonly selfModel: string
  readonly evidence: readonly SelfDriftEvidence[]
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
  /** Match prose focus to an existing open goal using a single Snap choice call (never creates duplicates). */
  readonly matchFocus: (focusText: string, threads: readonly ThreadToJudge[]) => Effect.Effect<string | null>
}
