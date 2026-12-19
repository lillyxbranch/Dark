import type { DayPage, Episode, FadingMemory } from "../memory/memory"
import { asRecord, asText } from "../shared/read"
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

export const extractPrompt = (episodes: readonly Episode[]): string =>
  [
    "You are the sleeping part of Vigil's mind, keeping what is durable from lived experience.",
    "Distill the episodes below into facts (what is true about the world or myself), reflections (what I understood) and skills (how to do something, rewritten when a procedure failed).",
    "Episodes:",
    ...episodes.map(episodeLine),
    "",
    'Answer with a JSON object like {"notes":[{"kind":"fact","subject":"the lamp","text":"The lamp is dim."}]}.',
    'kind is "fact", "reflection" or "skill"; subject is a short stable lowercase name for what the note is about.',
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

/** The first JSON value in an answer, fenced or surrounded by prose. */
const jsonIn = (answer: string): unknown => {
  const start = answer.search(/[[{]/)
  if (start === -1) return undefined
  const end = answer.lastIndexOf(answer[start] === "[" ? "]" : "}")
  if (end <= start) return undefined
  try {
    return JSON.parse(answer.slice(start, end + 1)) as unknown
  } catch {
    return undefined
  }
}

/**
 * Read a model's extraction answer, entries validated: either the structured
 * `{"notes": [...]}` the schema asks for, or a bare JSON array as a fallback.
 */
export const parseExtractedNotes = (answer: string): readonly ExtractedNote[] => {
  const parsed = jsonIn(answer)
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
    notes.push({ kind, subject, text })
  }
  return notes
}

/**
 * Read a model's weekly reflection: the structured `{"reflection": ...}` the
 * schema asks for, or trimmed text as a fallback, or nothing when it answered
 * NONE.
 */
export const parseReflection = (answer: string): string | null => {
  const structured = asRecord(jsonIn(answer))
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
        },
        required: ["kind", "subject", "text"],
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
