import { Effect } from "effect"
import type { DayPage, Episode, FadingMemory, NoteKind } from "../memory/memory"
import {
  dayPagePrompt,
  extractPrompt,
  gistPrompt,
  parseExtractedNotes,
  parseReflection,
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
  /** Facts and reflections distilled from episodes. */
  readonly extract: (episodes: readonly Episode[]) => Effect.Effect<readonly ExtractedNote[], unknown>
  /** The short form a fading memory is compressed to. */
  readonly gist: (memory: FadingMemory) => Effect.Effect<string, unknown>
  /** What the week's day pages add up to, or `null` when nothing surfaces. */
  readonly reflect: (pages: readonly DayPage[]) => Effect.Effect<string | null, unknown>
}

/**
 * Turn one text generator into the SleepModel: each call is a single
 * generation over the material sleep hands it, and the answer is parsed back
 * into what the harness can act on.
 *
 * The generator is the boundary: the daemon passes the pinned SubQ model,
 * tests pass a script.
 */
export const sleepModelFrom = (
  generate: (prompt: string) => Effect.Effect<string, unknown>,
): SleepModel => ({
  dayPage: (day) => generate(dayPagePrompt(day)),
  extract: (episodes) => generate(extractPrompt(episodes)).pipe(Effect.map(parseExtractedNotes)),
  gist: (memory) => generate(gistPrompt(memory)),
  reflect: (pages) => generate(reflectPrompt(pages)).pipe(Effect.map(parseReflection)),
})
