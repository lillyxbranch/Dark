import type { VigilEvent } from "./event"

const pad = (value: number, width = 2): string => String(value).padStart(width, "0")

/** `HH:mm:ss.SSS` from an ISO timestamp. */
export const clockTime = (iso: string): string => {
  const date = new Date(iso)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

const truncate = (text: string, max = 160): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)

/** Readable lines are always exactly one line. */
const oneLine = (text: string, max = 160): string => truncate(text.replace(/\s+/g, " ").trim(), max)

const isPrimitive = (value: unknown): value is string | number | boolean | null =>
  value === null || ["string", "number", "boolean"].includes(typeof value)

/**
 * The compact, human part of a tail line: what the event is about.
 * Special cases make the harness's own events read like sentences; everything
 * else falls back to the event's primitive fields.
 */
export const summarize = (event: VigilEvent): string => {
  if (event.type === "vigil.identity") {
    const card = event.data as { name?: unknown; nature?: unknown; drives?: unknown }
    const drives =
      card.drives && typeof card.drives === "object"
        ? Object.entries(card.drives)
            .map(([name, level]) => `${name} ${typeof level === "number" ? level.toFixed(2) : String(level)}`)
            .join(", ")
        : ""
    return oneLine(
      `${String(card.name ?? "Vigil")} - ${String(card.nature ?? "an autonomous entity")}${drives ? ` [${drives}]` : ""}`,
    )
  }
  const fields = Object.entries(event.data)
    .filter(([, value]) => isPrimitive(value))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ")
  return oneLine(fields)
}

/** One event as a single JSONL line. */
export const renderJsonl = (event: VigilEvent): string => `${JSON.stringify(event)}\n`

/** One event as a readable line: time, source, type, summary. */
export const renderTail = (event: VigilEvent): string =>
  `${clockTime(event.ts)}  ${event.source.padEnd(8)}  ${event.type.padEnd(26)}  ${summarize(event)}\n`
