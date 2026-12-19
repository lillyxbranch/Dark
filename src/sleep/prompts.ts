import type { DayPage, Episode, FadingMemory } from "../memory/memory"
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
    "Distill the episodes below into facts (what is true about the world or myself) and reflections (what I understood).",
    "Episodes:",
    ...episodes.map(episodeLine),
    "",
    'Answer with ONLY a JSON array of objects like {"kind":"fact","subject":"the lamp","text":"The lamp is dim."}.',
    'kind is "fact" or "reflection"; subject is a short stable lowercase name for what the note is about.',
    "Use [] when nothing is worth keeping.",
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
    "Answer NONE when nothing surfaces.",
  ].join("\n")

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const asText = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null

/** Read a model's extraction answer: a JSON array, fenced or surrounded by prose, entries validated. */
export const parseExtractedNotes = (answer: string): readonly ExtractedNote[] => {
  const start = answer.indexOf("[")
  const end = answer.lastIndexOf("]")
  if (start === -1 || end <= start) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(answer.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []

  const notes: ExtractedNote[] = []
  for (const entry of parsed) {
    const record = asRecord(entry)
    if (record === null) continue
    const kind = record.kind
    const subject = asText(record.subject)
    const text = asText(record.text)
    if ((kind !== "fact" && kind !== "reflection") || subject === null || text === null) continue
    notes.push({ kind, subject, text })
  }
  return notes
}

/** Read a model's weekly reflection: trimmed text, or nothing when it answered NONE. */
export const parseReflection = (answer: string): string | null => {
  const trimmed = answer.trim()
  return trimmed.length === 0 || trimmed.toUpperCase() === "NONE" ? null : trimmed
}
