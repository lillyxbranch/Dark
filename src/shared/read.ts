/**
 * Defensive readers for values that cross a boundary - model arguments, JSON
 * files - where anything may arrive and nothing may throw.
 */

/** Read a value as a plain object, or null when it is anything else. */
export const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/** A non-empty trimmed string, or undefined. */
export const asText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/** A finite number, or undefined. */
export const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

/** A boolean, or undefined. */
export const asBoolean = (value: unknown): boolean | undefined =>
  typeof value === "boolean" ? value : undefined

/** Parse JSON safely, returning undefined on malformed input. */
export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** Extract and parse the first JSON object or array from prose or fenced output. */
export const extractJson = (raw: string): unknown => {
  const start = raw.search(/[[{]/)
  if (start === -1) return undefined
  const close = raw[start] === "[" ? "]" : "}"
  const end = raw.lastIndexOf(close)
  if (end <= start) return undefined
  return parseJson(raw.slice(start, end + 1))
}

/** Read and parse a JSON scalar record stored under `key` in harness_state. */
export const readJsonState = (
  store: { readonly readState: (key: string) => string | null },
  key: string,
): Record<string, unknown> | null => {
  const raw = store.readState(key)
  return raw === null ? null : asRecord(parseJson(raw))
}
