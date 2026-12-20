import { Data, type Deferred, type Effect } from "effect"
import type { Computer } from "../../body/computer/computer"
import type { ProjectedThread } from "../limbic/attention"
import type { EpisodeInput, Memory, MemoryId, Thread } from "../memory/store/memory"
import type { DriveLevels } from "../identity/card"
import type { SelfModel } from "../identity/self-model"
import type { Moment } from "../rhythm/moment"
import type { Subconscious } from "../subconscious"

/**
 * What one tick needs from the mind.
 *
 * The port is a slice of the public `Memory` interface, so the real memory can
 * be handed to a tick unchanged and a test can swap in any implementation of
 * just these operations.
 */
export type MemoryPort = Pick<
  Memory,
  | "openLoops"
  | "dayPage"
  | "episodesOfDay"
  | "recentEpisodes"
  | "contradictions"
  | "readState"
  | "currentNotes"
  | "recall"
  | "drives"
>

/** What applying a tick's commit needs from the mind: the writes it leaves. */
export type CommitMemoryPort = Pick<
  Memory,
  "openLoops" | "writeEpisode" | "writeState" | "openThread" | "updateThread" | "touch" | "writeDrives"
>

/** One call the model asked the harness to make. */
export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: unknown
  /** Completes when the call is cancelled; a long call is interrupted with it. */
  readonly cancel?: Effect.Effect<void>
  /** Progress for a long call, as the harness displays it. */
  readonly progress?: (update: Readonly<Record<string, unknown>>) => Effect.Effect<void>
}

/** What a tool hands back to the model. */
export interface ToolOutcome {
  readonly output?: unknown
  readonly content?: string
  /** The call was refused; the model sees why and may try something else. */
  readonly isError?: boolean
}

export type TickFailureReason =
  | "budget"
  | "timeout"
  | "model"
  | "context"
  | "unknown-tool"
  | "cancelled"

/** One tick's failure: the loop survives it, the tick does not. */
export class TickError extends Data.TaggedError("TickError")<{
  readonly reason: TickFailureReason
  readonly message: string
}> {}

export type ToolExecute = (call: ToolCall) => Effect.Effect<ToolOutcome, TickError>

/** A tool as the model sees it: its name, what it does, and the schema of its arguments. */
export interface ToolSpec {
  readonly name: string
  readonly description: string
  /** The JSON Schema of the tool's arguments, sent with every request. */
  readonly parameters: Record<string, unknown>
}

/**
 * Any tool a turn may use beyond rest: its description and behaviour.
 *
 * It lives here, beside the other harness types, because both the brain's
 * tools and the self-model's tool are built from it - the brain must not
 * depend on the self to name its own seam.
 */
export interface TickTool {
  readonly spec: ToolSpec
  readonly execute: ToolExecute
}

/** One external action Vigil took during a turn, recorded for autonomic filing. */
export interface TurnAction {
  readonly name: string
  /** The arguments the call was made with, as the model sent them. */
  readonly input: unknown
  readonly result: string
  /** The world refused it or it failed; the model saw why and moved on. */
  readonly isError?: boolean
}

/** One memory that came to mind during the turn, as the filer sees it. */
export interface TurnRecall {
  /** The memory's stable id (`episode:12`, `note:3`). */
  readonly id: string
  /** What surfaced: the gist once an episode is compressed, else its summary. */
  readonly text: string
}

/** The tools of one bounded turn: purely external world/computer tools. */
export interface TickTools {
  readonly specs: readonly ToolSpec[]
  readonly execute: ToolExecute
  /** Completes when the turn must stop because its call budget ran out. */
  readonly aborted: Deferred.Deferred<TickError>
  /** How many tool calls have been made so far. */
  readonly calls: Effect.Effect<number>
  /** External actions taken during this turn, in order. */
  readonly actions: Effect.Effect<readonly TurnAction[]>
}

/** How hard the harness asks the model to think before it answers. */
export type ReasoningEffort = "low" | "high" | "max"

/** One bounded agentic turn: the model reasons, calls tools, observes, repeats - until it rests. */
export interface ModelTurn {
  /** Stable prefix (system prompt), assembled for prefix caching across steps and beats. */
  readonly context: string
  /** Optional trimmed system context if overflow shedding targets it. */
  readonly trimmedContext?: string
  /** Volatile per-beat wake moment and prompt (user message). */
  readonly prompt: string
  /** The same wake prompt without cued recalls: shed first on context overflow. */
  readonly trimmedPrompt?: string
  readonly tools: TickTools
  /** Chosen by the harness from what holds me: routine, ordinary, or stuck. */
  readonly reasoningEffort?: ReasoningEffort
}

/**
 * What the model spent on one turn, when the client can measure it: real
 * token usage replaces the nominal per-tick charge in the energy budget.
 * Reasoning tokens are billed as output and counted inside `output`.
 */
export interface TokenUsage {
  readonly input: number
  readonly output: number
  readonly reasoning?: number
  /** Prompt tokens served from SubQ's prefix cache. */
  readonly cached?: number
}

/** What one bounded turn reports back to the harness. */
export interface TurnReport {
  readonly usage?: TokenUsage
  /** Conscious text Vigil spoke or thought during the turn. */
  readonly text?: string
  /**
   * The answer was cut off at the output cap even after a retry with more
   * room: the tick closes honestly instead of pretending it finished.
   */
  readonly truncated?: boolean
}

export interface Model {
  readonly turn: (input: ModelTurn) => Effect.Effect<TurnReport, TickError>
}

/** The world around the room: what time it is, and what tools this body has. */
export interface World {
  readonly moment: () => Effect.Effect<Moment>
  /** The room's computer, when the world has one: its apps are the tools beyond rest. */
  readonly computer?: Computer
}

export interface Clock {
  readonly now: () => Effect.Effect<Date>
}

/** The part of the subconscious a tick uses: episode judgment and optional per-tick routing/attention/focus matching. */
export type SubconsciousPort = Pick<Subconscious, "judgeEpisode"> &
  Partial<Pick<Subconscious, "judgeTick" | "matchFocus">>

/** Autonomic post-tick filing: distills what Vigil lived into episodic memory and open loops. */
export interface TurnFiling {
  readonly episode: string | null
  readonly linger: string | null
  readonly openLoops: {
    readonly add: readonly { readonly title: string; readonly summary: string }[]
    readonly complete: readonly string[]
    readonly abandon: readonly string[]
  }
  readonly focus: string | null
  /** Ids of the recalls the turn actually used; only those are strengthened. */
  readonly usedRecalls: readonly string[]
}

/**
 * Everything one tick leaves in the mind, as a value.
 *
 * `runTick` only computes it - no write happens during the turn or after it.
 * The beat that lives the tick applies the whole commit inside one memory
 * transaction together with its survival bookkeeping, so a crash can never
 * keep half of a tick.
 */
export interface TickCommit {
  /** The episode the turn lived, if it lived one. */
  readonly episode: EpisodeInput | null
  /**
   * The lingering thought the turn kept for its future self, if any. It is a
   * thought, not a belief: it lives in harness state and is never a note.
   */
  readonly linger: string | null
  /** How the turn changed the open loops. */
  readonly openLoops: TurnFiling["openLoops"]
  /**
   * The open loop autonomic filing settled on, to hold and strengthen. A loop
   * filing just added has no id yet: it is held by title once opened.
   */
  readonly focus: ProjectedThread | null
  /** How I feel after the turn. */
  readonly drives: DriveLevels
  /**
   * When those drives were felt: the tick's start. Persisting it keeps drift
   * honest across retries and long turns - the time a turn took is drifted by
   * the next wake instead of being lost between the two.
   */
  readonly feltAt: string
  /** Memories that surfaced this tick and should be strengthened. */
  readonly touched: readonly MemoryId[]
}

export interface TurnFilerInput {
  readonly thought: string
  readonly actions: readonly TurnAction[]
  readonly inbox: readonly string[]
  readonly openLoops: readonly { readonly id: string; readonly title: string; readonly summary: string }[]
  readonly currentFocus: string | null
  /** What came to mind this beat, with stable ids the filing can refer to. */
  readonly recalls: readonly TurnRecall[]
}

export interface TurnFiler {
  readonly file: (input: TurnFilerInput) => Effect.Effect<TurnFiling, unknown>
}

/** The four things a tick runs against; tests replace every one of them. */
export interface TickPorts {
  readonly model: Model
  readonly memory: MemoryPort
  readonly world: World
  readonly clock: Clock
  /** The identity block read into working memory; absent in a bare tick. */
  readonly self?: SelfModel
  /** The subconscious decision model (Snap). */
  readonly subconscious?: SubconsciousPort
  /** Autonomic post-tick filer (Savant low-effort structured output); falls back to heuristic when absent. */
  readonly filer?: TurnFiler
}
