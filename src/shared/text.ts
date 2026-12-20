/**
 * Text helpers shared by every layer: one name per idea, so a tokenizer or a
 * stopword list is never declared twice with two meanings.
 */

/** Keep a number inside a range. */
export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** A whole number as fixed-width text: `padNumber(7)` is `"07"`, `padNumber(7, 3)` is `"007"`. */
export const padNumber = (value: number, width = 2): string => String(value).padStart(width, "0")

/** Keep a number inside 0..1. */
export const clamp01 = (value: number): number => clamp(value, 0, 1)

/** The words of a text: lowercase, unicode letters, digits and underscore. */
export const wordsOf = (text: string): readonly string[] => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []

/** Words too common to say anything about what a text is about. */
export const STOPWORDS: ReadonlySet<string> = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "to", "of", "in", "on", "at", "for", "with", "is", "are",
  "was", "were", "be", "been", "am", "it", "its", "this", "that", "these", "those", "i", "me", "my", "you", "your",
  "we", "our", "they", "them", "their", "he", "she", "his", "her", "as", "by", "from", "not", "no", "yes", "do",
  "does", "did", "so", "what", "when", "where", "who", "how", "why", "about", "into", "over", "under", "again",
  "just", "now", "have", "has", "had", "will", "would", "can", "could", "should", "may", "might", "must",
  "one", "out", "there", "more", "most", "only", "other", "same", "some", "than", "too", "very", "while",
  "above", "after", "all", "any", "because", "before", "being", "below", "between", "both", "down", "during",
  "each", "few", "off", "once", "such", "through", "until",
])

/** The meaningful words of a text: lowercase, long enough, not a stopword. */
export const termsOf = (text: string): readonly string[] =>
  wordsOf(text).filter((term) => term.length >= 3 && !STOPWORDS.has(term))

/** At most `max` characters, with an ellipsis when cut. */
export const truncate = (text: string, max = 160): string =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`

/** One line, never longer than `max`: whitespace folded, ends trimmed. */
export const oneLine = (text: string, max = 160): string => truncate(text.replace(/\s+/g, " ").trim(), max)
