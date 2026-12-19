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
