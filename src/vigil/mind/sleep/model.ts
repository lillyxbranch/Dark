import { Effect } from "effect"
import type { ReasoningEffort } from "../tick/ports"
import type { Contradiction, DayPage, Episode, FadingMemory, NoteKind } from "../memory/store/memory"
import {
  dayPagePrompt,
  evolveSelfPrompt,
  EXTRACTION_SCHEMA,
  extractPrompt,
  gistPrompt,
  parseExtractedNotes,
  parseReflection,
  REFLECTION_SCHEMA,
  reflectPrompt,
} from "./prompts"

/** One day as the night sees it: the date and everything lived on it. */
export interface DayToSleep {
  readonly day: string
  readonly episodes: readonly Episode[]
}

/** A durable belief distilled out of episodes. */
export interface ExtractedNote {
  readonly kind: Extract<NoteKind, "fact" | "reflection" | "skill">
  readonly subject: string
  readonly text: string
  /** Positions in the episode batch this note came from; absent when the model named none. */
  readonly sourceEpisodeIndices?: readonly number[]
}

/**
 * The model work of sleep: the few places consolidation needs language rather
 * than bookkeeping.
 *
 * Sleep is the subconscious, not a second conversation - each call is one shot
 * with no tools and no history, and the harness decides what to do with the
 * answer. Every call goes through the pinned SubQ provider; tests hand in a
 * scripted fake instead.
 */
export interface SleepModel {
  /** The night's page for one day, written from its episodes. */
  readonly dayPage: (day: DayToSleep) => Effect.Effect<string, unknown>
  /** Facts and reflections distilled from episodes (settling active contradictions when lived evidence resolves them). */
  readonly extract: (
    episodes: readonly Episode[],
    contradictions?: readonly Contradiction[],
  ) => Effect.Effect<readonly ExtractedNote[], unknown>
  /** The short form a fading memory is compressed to. */
  readonly gist: (memory: FadingMemory) => Effect.Effect<string, unknown>
  /** What the week's day pages add up to, or `null` when nothing surfaces. */
  readonly reflect: (pages: readonly DayPage[]) => Effect.Effect<string | null, unknown>
  /** Organically integrate a new append-only self-model when lived experience shifts who Vigil is. */
  readonly evolveSelf?: (
    currentSelf: string | null,
    episodes: readonly Episode[],
    dayPages: readonly DayPage[],
  ) => Effect.Effect<string | null, unknown>
}

/** A structured answer to ask the API for: a named JSON schema. */
export interface AnswerFormat {
  readonly name: string
  readonly schema: Record<string, unknown>
}

/**
 * A backstop on one sleep generation, above the SubQ layer's own generation
 * budget: if the provider layer ever fails to bound a call, consolidation
 * still ends instead of hanging on a dead connection.
 */
export const SLEEP_CALL_TIMEOUT_MS = 10 * 60_000

/** One generation, bounded: sleep never waits on a call forever. */
const bounded = (effect: Effect.Effect<string, unknown>): Effect.Effect<string, unknown> =>
  effect.pipe(Effect.timeout(SLEEP_CALL_TIMEOUT_MS))

/** The format extraction answers in: notes the memory can store as they are. */
export const extractionFormat: AnswerFormat = { name: "extracted_notes", schema: EXTRACTION_SCHEMA }

/** The format the weekly reflection answers in: one reflection, or null. */
export const reflectionFormat: AnswerFormat = { name: "weekly_reflection", schema: REFLECTION_SCHEMA }

/**
 * Turn one text generator into the SleepModel: each call is a single
 * generation over the material sleep hands it, and the answer is parsed back
 * into what the harness can act on.
 *
 * Extraction and reflection ask for a structured answer (a JSON schema the API
 * enforces) and still parse tolerantly - a malformed answer is no answer, not a
 * crash. The generator is the boundary: the daemon passes the pinned SubQ
 * model, tests pass a script.
 */
export const sleepModelFrom = (
  generate: (
    prompt: string,
    format?: AnswerFormat,
    options?: { readonly effort?: ReasoningEffort },
  ) => Effect.Effect<string, unknown>,
): SleepModel => ({
  dayPage: (day) => bounded(generate(dayPagePrompt(day), undefined, { effort: "high" })),
  extract: (episodes, contradictions) =>
    bounded(generate(extractPrompt(episodes, contradictions), extractionFormat, { effort: "high" })).pipe(
      Effect.map(parseExtractedNotes),
    ),
  gist: (memory) => bounded(generate(gistPrompt(memory), undefined, { effort: "low" })),
  reflect: (pages) =>
    bounded(generate(reflectPrompt(pages), reflectionFormat, { effort: "max" })).pipe(
      Effect.map(parseReflection),
    ),
  evolveSelf: (currentSelf, episodes, dayPages) =>
    bounded(generate(evolveSelfPrompt(currentSelf, episodes, dayPages), undefined, { effort: "high" })).pipe(
      Effect.map((raw) => {
        const trimmed = raw.trim()
        return trimmed.length === 0 || trimmed.toUpperCase() === "NONE" ? null : trimmed
      }),
    ),
})
