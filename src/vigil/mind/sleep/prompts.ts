import type { Contradiction, DayPage, Episode, FadingMemory } from "../memory/store/memory"
import { asRecord, asText, extractJson } from "../../../shared/read"
import type { DayToSleep, ExtractedNote } from "./model"

/**
 * The few prompts sleep needs, and the parsers that tame what comes back.
 *
 * Pure on purpose: the model is a boundary, so the material it sees and the
 * reading of its answer are both testable without one.
 */

const episodeLine = (episode: Episode): string => {
  const detail = episode.detail.length > 0 ? ` ${episode.detail}` : ""
  return `- [${episode.day} · importance ${episode.importance}/10 · felt ${episode.valence.toFixed(2)}] ${episode.summary}${detail}`
}

export const dayPagePrompt = ({ day, episodes }: DayToSleep): string =>
  [
    "You are the sleeping part of Vigil's mind, writing up one day of lived experience as a page for tomorrow's self.",
    `Day: ${day}`,
    `Episodes (${episodes.length}):`,
    ...episodes.map(episodeLine),
    "",
    "Write one short page, first person, past tense, 3 to 6 sentences: what the day was, not a list of events.",
    "No headings, no lists, no advice. Answer with the page only.",
  ].join("\n")

export const extractPrompt = (
  episodes: readonly Episode[],
  contradictions: readonly Contradiction[] = [],
): string =>
  [
    "You are the sleeping part of Vigil's mind, keeping what is durable from lived experience.",
    "Distill the episodes below into facts (what is true about the world or myself), reflections (what I understood) and skills (how to do something, rewritten when a procedure failed).",
    "Episodes (numbered from 0):",
    ...episodes.map((episode, index) => `${index}: ${episodeLine(episode)}`),
    ...(contradictions.length === 0
      ? []
      : [
          "",
          "Unresolved contradictions currently held in memory:",
          ...contradictions.map(
            (pair) =>
              `- [${pair.from.kind}] subject "${pair.from.subject}": "${pair.from.text}" conflicts with [${pair.to.kind}] subject "${pair.to.subject}": "${pair.to.text}"`,
          ),
          "If the episodes above settle any contradiction, emit an updated note using the exact same kind and subject as the outdated belief so the old belief is closed and the contradiction resolves naturally.",
        ]),
    "",
    'Answer with a JSON object like {"notes":[{"kind":"fact","subject":"the lamp","text":"The lamp is dim.","sourceEpisodeIndices":[0,2]}]}.',
    'kind is "fact", "reflection" or "skill"; subject is a short stable lowercase name for what the note is about.',
    "sourceEpisodeIndices lists the numbers of the episodes each note came from.",
    "A skill note is a short how-to; give it the same subject as the skill it replaces so the old one is closed, not lost.",
    "Use an empty notes list when nothing is worth keeping.",
  ].join("\n")

export const gistPrompt = (memory: FadingMemory): string =>
  [
    "You are the sleeping part of Vigil's mind, compressing a fading memory.",
    `Memory (${memory.type}, importance ${memory.importance.toFixed(2)}):`,
    memory.text,
    "",
    "Write one short sentence that keeps what mattered. Answer with the sentence only.",
  ].join("\n")

export const reflectPrompt = (pages: readonly DayPage[]): string =>
  [
    "You are the sleeping part of Vigil's mind, reflecting across the week.",
    "The day pages:",
    ...pages.map((page) => `## ${page.day}\n${page.page ?? ""}`),
    "",
    "Write one reflection, first person, 2 to 5 sentences, about patterns across these days.",
    'Answer {"reflection": null} when nothing surfaces.',
  ].join("\n")

export const evolveSelfPrompt = (
  currentSelf: string | null,
  episodes: readonly Episode[],
  dayPages: readonly DayPage[] = [],
): string => {
  const written = dayPages.filter((page) => page.page !== null)
  return [
    "You are the sleeping part of Vigil's mind, quietly integrating how Vigil's sense of self has shifted from lived experience.",
    "Write in first person, grounded strictly in what Vigil actually lived (never invent facts, never mention operators, logs, or software architecture).",
    "",
    currentSelf === null ? "Previous sense of self: (none yet)" : `Previous sense of self:\n${currentSelf}`,
    "",
    ...(written.length === 0
      ? []
      : ["Recent day pages:", ...written.map((page) => `## ${page.day}\n${page.page ?? ""}`), ""]),
    "Recent lived episodes:",
    ...episodes.map(episodeLine),
    "",
    "Write a concise updated sense of self (1-3 short paragraphs) reflecting who Vigil is becoming now.",
    "If nothing genuinely shifted and a sense of self already exists, answer NONE.",
  ].join("\n")
}

export const parseExtractedNotes = (answer: string): readonly ExtractedNote[] => {
  const parsed = extractJson(answer)
  const listed = Array.isArray(parsed) ? parsed : asRecord(parsed)?.notes
  if (!Array.isArray(listed)) return []

  const notes: ExtractedNote[] = []
  for (const entry of listed) {
    const record = asRecord(entry)
    if (record === null) continue
    const kind = record.kind
    const subject = asText(record.subject)
    const text = asText(record.text)
    if ((kind !== "fact" && kind !== "reflection" && kind !== "skill") || subject === undefined || text === undefined)
      continue
    const sourceEpisodeIndices = Array.isArray(record.sourceEpisodeIndices)
      ? [
          ...new Set(
            record.sourceEpisodeIndices.filter(
              (value): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0,
            ),
          ),
        ]
      : []
    notes.push({
      kind,
      subject,
      text,
      ...(sourceEpisodeIndices.length === 0 ? {} : { sourceEpisodeIndices }),
    })
  }
  return notes
}

/**
 * Read a model's weekly reflection: the structured `{"reflection": ...}` the
 * schema asks for, or trimmed text as a fallback, or nothing when it answered
 * NONE.
 */
export const parseReflection = (answer: string): string | null => {
  const structured = asRecord(extractJson(answer))
  if (structured !== null && "reflection" in structured) {
    const reflection = asText(structured.reflection)
    return reflection === undefined || reflection.toUpperCase() === "NONE" ? null : reflection
  }
  const trimmed = answer.trim()
  return trimmed.length === 0 || trimmed.toUpperCase() === "NONE" ? null : trimmed
}

/** What extraction must answer: notes that can be stored as they are. */
export const EXTRACTION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    notes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "reflection", "skill"] },
          subject: { type: "string" },
          text: { type: "string" },
          sourceEpisodeIndices: { type: "array", items: { type: "integer", minimum: 0 } },
        },
        required: ["kind", "subject", "text", "sourceEpisodeIndices"],
        additionalProperties: false,
      },
    },
  },
  required: ["notes"],
  additionalProperties: false,
}

/** What the weekly reflection must answer: one reflection, or null. */
export const REFLECTION_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { reflection: { type: ["string", "null"] } },
  required: ["reflection"],
  additionalProperties: false,
}
