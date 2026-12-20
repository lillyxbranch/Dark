import { Effect } from "effect"
import type { VigilEventInput } from "../../../dark/logging/event"
import { asRecord, asText, extractJson } from "../../../shared/read"
import { oneLine } from "../../../shared/text"
import { sharedWords } from "../limbic/attention"
import type {
  ReasoningEffort,
  TurnAction,
  TurnFiler,
  TurnFilerInput,
  TurnFiling,
  TurnRecall,
} from "./ports"

/**
 * Autonomic post-tick filing: the invisible subconscious step after Vigil
 * finishes a natural beat.
 *
 * Humans never fill out a mandatory 3-field exit form or manage a CRUD task
 * list inside their skull. Instead, Vigil simply thinks and acts through the
 * external computer; after the beat ends, this low-effort structured pass
 * quietly files what happened into episodic memory, updates open loops
 * (intentions that arose, completed, or faded), and notes any lingering
 * thought for the next wake.
 */

export const FILING_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    episode: { type: ["string", "null"] },
    linger: { type: ["string", "null"] },
    openLoops: {
      type: "object",
      properties: {
        add: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              summary: { type: "string" },
            },
            required: ["title", "summary"],
            additionalProperties: false,
          },
        },
        complete: { type: "array", items: { type: "string" } },
        abandon: { type: "array", items: { type: "string" } },
      },
      required: ["add", "complete", "abandon"],
      additionalProperties: false,
    },
    focus: { type: ["string", "null"] },
    usedRecalls: { type: "array", items: { type: "string" } },
  },
  required: ["episode", "linger", "openLoops", "focus", "usedRecalls"],
  additionalProperties: false,
}

export const filingFormat = { name: "turn_filing", schema: FILING_SCHEMA } as const

/** How much of an action's input and result the filer is shown, in characters. */
const ACTION_INPUT_CHARS = 500
const ACTION_RESULT_CHARS = 400

/** How much of a recall's text the filer is shown, in characters. */
const RECALL_TEXT_CHARS = 300

/** A tool call's input as one bounded line, whatever shape it arrived in. */
const inputLine = (input: unknown, max: number): string => {
  if (input === undefined) return ""
  if (typeof input === "string") return oneLine(input, max)
  let text: string
  try {
    text = JSON.stringify(input) ?? String(input)
  } catch {
    text = String(input)
  }
  return oneLine(text, max)
}

/**
 * The machinery's words. The filer reads them in its own instructions
 * (open loops, beats, tools, episodes, prompts, models, tokens), so it can
 * echo them into a memory Vigil will later read as her own life: that echo is
 * a fourth-wall leak. Each entry is the singular; the pattern catches plurals.
 */
export const FOURTH_WALL_WORDS = [
  "open loop",
  "prompt",
  "prompt section",
  "drive",
  "file",
  "language",
  "beat",
  "system",
  "episode",
  "token",
  "model",
  "harness",
  "tool",
  "operator",
  "builder",
  "simulation",
  "sandbox",
  "llm",
  "ai",
  "artificial intelligence",
  "read-only",
] as const

export type FourthWallWord = (typeof FOURTH_WALL_WORDS)[number]

/** One literal stretch of a pattern: everything but letters and spaces. */
const literal = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** One whole word or phrase, singular or plural, whatever its case. */
const FOURTH_WALL_PATTERNS = FOURTH_WALL_WORDS.map((word) => ({
  word,
  pattern: new RegExp(`\\b${literal(word)}(?:e?s)?\\b`, "i"),
}))

/** Which of the machinery's words appear in `text`, in the order they are declared. */
export const fourthWallLeaks = (text: string): readonly FourthWallWord[] =>
  FOURTH_WALL_PATTERNS.filter(({ pattern }) => pattern.test(text)).map(({ word }) => word)

/** The negative fourth-wall rule the filer reads, naming every word it must not write. */
export const FOURTH_WALL_RULE = `- In the text you write, stay inside Vigil's life: never mention the machinery behind the room - no ${FOURTH_WALL_WORDS.map((word) => `"${word}"`).join(", ")}.`

/** One leaked stretch of filing text: the machinery's words, and what carried them. */
export interface FourthWallLeak {
  readonly terms: readonly FourthWallWord[]
  /** One bounded line of the text that leaked. */
  readonly text: string
}

/** The diagnostic event a leak is logged as. It is harness-side only: Vigil never sees it. */
export const fourthWallLeakEvent = (leak: FourthWallLeak): VigilEventInput => ({
  type: "fourth-wall",
  source: "vigil",
  data: { surface: "filer", terms: leak.terms.join(", "), text: leak.text },
})

/** How much of a leaked text the event keeps, in characters. */
const LEAK_TEXT_CHARS = 240

/** The text a filing leaves behind: what can become a memory Vigil reads back. */
export const filingTexts = (filing: TurnFiling): readonly string[] => [
  ...(filing.episode === null ? [] : [filing.episode]),
  ...(filing.linger === null ? [] : [filing.linger]),
  ...filing.openLoops.add.flatMap((loop) => [loop.title, loop.summary]),
  ...filing.openLoops.complete,
  ...filing.openLoops.abandon,
]

/** Every leak a filing carries: the machinery's words in what it leaves behind. */
export const filingLeaks = (filing: TurnFiling): readonly FourthWallLeak[] =>
  filingTexts(filing).flatMap((text) => {
    const terms = fourthWallLeaks(text)
    return terms.length === 0 ? [] : [{ terms, text: oneLine(text, LEAK_TEXT_CHARS) }]
  })

/** One recorded action as the filer reads it: `name(input) -> result`, single-line and bounded. */
const actionLine = (action: TurnAction, inputMax: number, resultMax: number): string =>
  `${action.name}(${inputLine(action.input, inputMax)}) -> ${oneLine(action.result, resultMax)}`

export const filingPrompt = (input: TurnFilerInput): string => {
  const actions =
    input.actions.length === 0
      ? ["(none)"]
      : input.actions.map((a) => `- ${actionLine(a, ACTION_INPUT_CHARS, ACTION_RESULT_CHARS)}`)
  const loops =
    input.openLoops.length === 0
      ? ["(none)"]
      : input.openLoops.map((l) => `- ${l.id}: ${l.title}${l.summary ? ` — ${l.summary}` : ""}`)
  const recalls =
    input.recalls.length === 0
      ? ["(none)"]
      : input.recalls.map((recall) => `- ${recall.id}: ${oneLine(recall.text, RECALL_TEXT_CHARS)}`)
  return [
    "You are the quiet, autonomic memory-filing layer of Vigil's mind.",
    "Vigil just finished one lived beat. Distill what happened into episodic memory and update open loops naturally.",
    "",
    "What arrived in front of Vigil:",
    ...(input.inbox.length === 0 ? ["(nothing)"] : input.inbox.map((line) => `- ${line}`)),
    "",
    "External actions Vigil took:",
    ...actions,
    "",
    "What Vigil thought/said:",
    input.thought.trim().length > 0 ? input.thought.trim() : "(silence)",
    "",
    "What came to mind, by id:",
    ...recalls,
    "",
    "Open loops currently on Vigil's mind:",
    ...loops,
    `Current focus: ${input.currentFocus ?? "(none)"}`,
    "",
    "Rules:",
    FOURTH_WALL_RULE,
    "- episode: 1-3 first-person past-tense sentences of what actually happened this beat (null only if completely empty).",
    "- linger: one brief lingering thought or intention carrying into the next moment (or null).",
    "- openLoops.add: ONLY genuinely new ongoing intentions Vigil committed to (keep list lean; do not duplicate existing loops).",
    "- openLoops.complete / abandon: exact id or title of existing loops that finished or were let go.",
    "- focus: the id or title of the open loop most alive right now, or null.",
    "- usedRecalls: ids of the memories above that actually shaped this beat. Something merely glimpsed is not used; empty when none were.",
  ].join("\n")
}

const stringList = (raw: unknown): readonly string[] =>
  Array.isArray(raw) ? raw.map((item) => asText(item)).filter((item): item is string => item !== undefined) : []

export const parseTurnFiling = (raw: string): TurnFiling | null => {
  const parsed = asRecord(extractJson(raw))
  if (parsed === null) return null
  const loops = asRecord(parsed.openLoops) ?? {}
  const addRaw = Array.isArray(loops.add) ? loops.add : []
  const add = addRaw.flatMap((entry) => {
    const rec = asRecord(entry)
    const title = asText(rec?.title)
    if (title === undefined) return []
    return [{ title, summary: asText(rec?.summary) ?? "" }]
  })
  return {
    episode: asText(parsed.episode) ?? null,
    linger: asText(parsed.linger) ?? null,
    openLoops: {
      add,
      complete: stringList(loops.complete),
      abandon: stringList(loops.abandon),
    },
    focus: asText(parsed.focus) ?? null,
    usedRecalls: stringList(parsed.usedRecalls),
  }
}

/** A conservative overlap bar: this many meaningful words must be shared. */
const CLEAR_OVERLAP_WORDS = 2

/**
 * The lexical fallback for an under-reporting filer: a recall whose text
 * clearly overlaps the turn's thought counts as used.
 */
export const overlappingRecalls = (recalls: readonly TurnRecall[], thought: string): readonly string[] =>
  recalls
    .filter((recall) => sharedWords(recall.text, thought) >= CLEAR_OVERLAP_WORDS)
    .map((recall) => recall.id)

/** Deterministic fallback filer when no LLM filer is configured (tests or offline). */
export const heuristicFiling = (input: TurnFilerInput): TurnFiling => {
  const thought = input.thought.trim()
  const actionSummary = input.actions.map((a) => actionLine(a, 80, 80)).join("; ")
  const episode =
    thought.length > 0
      ? thought
      : actionSummary.length > 0
        ? `I acted: ${actionSummary}.`
        : null
  return {
    episode,
    linger: null,
    openLoops: { add: [], complete: [], abandon: [] },
    focus: input.currentFocus,
    usedRecalls: overlappingRecalls(input.recalls, thought),
  }
}

/** How long filing may take before the beat's own bookkeeping falls back to the heuristic. */
export const FILER_TIMEOUT_MS = 60_000

export const makeTurnFiler = (
  generate: (
    prompt: string,
    format: { readonly name: string; readonly schema: Record<string, unknown> },
    options: { readonly effort: ReasoningEffort },
  ) => Effect.Effect<string, unknown>,
  /** Called for each stretch of filed text that leaks the machinery's language. */
  onLeak?: (leak: FourthWallLeak) => void,
): TurnFiler => {
  const report = (filing: TurnFiling): TurnFiling => {
    if (onLeak !== undefined) {
      for (const leak of filingLeaks(filing)) onLeak(leak)
    }
    return filing
  }
  return {
    file: (input) =>
      generate(filingPrompt(input), filingFormat, { effort: "low" }).pipe(
        // A beat never waits on its own bookkeeping: fall back to the heuristic.
        Effect.timeout(FILER_TIMEOUT_MS),
        Effect.map((raw) => {
          const filing = parseTurnFiling(raw)
          return filing === null ? heuristicFiling(input) : report(filing)
        }),
        Effect.catchCause(() => Effect.succeed(heuristicFiling(input))),
      ),
  }
}
