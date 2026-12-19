import { oneLine, truncate } from "../shared/text"
import type { VigilEvent } from "./event"

const pad = (value: number, width = 2): string => String(value).padStart(width, "0")

/** `HH:mm:ss.SSS` from an ISO timestamp. */
export const clockTime = (iso: string): string => {
  const date = new Date(iso)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

/** Whether the readable tail should use color: an interactive terminal, without NO_COLOR. */
export const colorsAvailable = (): boolean => Boolean(process.stderr.isTTY) && (process.env.NO_COLOR ?? "") === ""

const RESET = "\x1b[0m"

/** Pad `text` to `width` terminal columns: wide characters and ANSI codes count as displayed. */
export const padColumns = (text: string, width: number): string =>
  `${text}${" ".repeat(Math.max(0, width - Bun.stringWidth(text)))}`

/** Narrower than this and wrapping hurts more than it helps: the summary stays whole. */
const MIN_WRAP_WIDTH = 20

/** The terminal width the readable tail wraps to, when the stderr stream reports one. */
const terminalColumns = (): number | undefined => (process.stderr as { columns?: number }).columns

/** Paint `text` with a CSS color name when color is enabled (Bun's native ANSI support). */
const paint = (text: string, color: string | undefined, enabled: boolean): string => {
  if (!enabled || !color) return text
  const code = Bun.color(color, "ansi")
  return code ? `${code}${text}${RESET}` : text
}

/** The color of an event type: failures first, then one hue per organ. */
const typeColor = (type: string): string | undefined => {
  if (type.includes("failed") || type.includes("error")) return "red"
  if (type.startsWith("vigil.tick")) return "green"
  if (
    type.startsWith("vigil.breath") ||
    type.startsWith("vigil.boot") ||
    type.startsWith("vigil.woke") ||
    type.startsWith("vigil.ready") ||
    type.startsWith("vigil.room")
  )
    return "blue"
  if (type.startsWith("computer.call")) return "cyan"
  if (type.startsWith("vigil.identity") || type.startsWith("vigil.bootstrap") || type.startsWith("vigil.shutdown"))
    return "magenta"
  return undefined
}

const isPrimitive = (value: unknown): value is string | number | boolean | null =>
  value === null || ["string", "number", "boolean"].includes(typeof value)

/** One primitive field; a verdict (`ok`) is highlighted by its answer. */
const field = (key: string, value: unknown, color: boolean): string => {
  const text = `${key}=${String(value)}`
  if (key === "ok") return paint(text, value === true ? "green" : "red", color)
  return text
}

const number = (data: Readonly<Record<string, unknown>>, key: string, digits = 0): string =>
  typeof data[key] === "number" ? (data[key] as number).toFixed(digits) : String(data[key] ?? "-")

/**
 * The compact, human part of a tail line: what the event is about.
 * Special cases make the harness's own events read like sentences; everything
 * else falls back to the event's primitive fields.
 */
export const summarize = (event: VigilEvent, color = false): string => {
  if (event.type === "vigil.identity") {
    const card = event.data as { name?: unknown; nature?: unknown; drives?: unknown }
    const drives =
      card.drives && typeof card.drives === "object"
        ? Object.entries(card.drives)
            .map(([name, level]) => `${name} ${typeof level === "number" ? level.toFixed(2) : String(level)}`)
            .join(", ")
        : ""
    return oneLine(
      `${paint(String(card.name ?? "Vigil"), "magenta", color)} - ${String(card.nature ?? "an autonomous entity")}${drives ? ` [${drives}]` : ""}`,
    )
  }

  if (event.type === "computer.call") {
    const call = event.data as { name?: unknown; ok?: unknown; content?: unknown }
    const head = `${String(call.name ?? "call")}  ${paint(`ok=${String(call.ok === true)}`, call.ok === true ? "green" : "red", color)}`
    return oneLine(call.content === undefined ? head : `${head}  ${truncate(String(call.content), 120)}`)
  }

  if (event.type === "vigil.tick") {
    const parts = [
      `calls=${number(event.data, "toolCalls")}`,
      `tokens=${number(event.data, "inputTokens")}/${number(event.data, "outputTokens")}`,
      `episode=${String(event.data.episode ?? "-")}`,
      `focus=${String(event.data.focus ?? "-")}`,
      `energy=${number(event.data, "energy", 2)}`,
    ]
    return oneLine(parts.join(" · "))
  }

  const fields = Object.entries(event.data)
    .filter(([, value]) => isPrimitive(value))
    .map(([key, value]) => field(key, value, color))
    .join(" ")
  return oneLine(fields)
}

/** One event as a single JSONL line. */
export const renderJsonl = (event: VigilEvent): string => `${JSON.stringify(event)}\n`

/** Options for one readable tail line. */
export interface TailOptions {
  readonly color?: boolean
  /** Terminal width to wrap a long summary to; defaults to stderr's width when it has one. */
  readonly columns?: number
}

/**
 * One event as a readable line: time, source, type, summary.
 *
 * The summary wraps at the terminal width when one is known, with a hanging
 * indent so continuation lines line up under it; ANSI codes survive the wrap.
 */
export const renderTail = (event: VigilEvent, options: TailOptions = {}): string => {
  const color = options.color ?? colorsAvailable()
  const time = paint(clockTime(event.ts), "gray", color)
  const source = paint(padColumns(event.source, 8), "gray", color)
  const type = paint(padColumns(event.type, 26), typeColor(event.type), color)
  const head = `${time}  ${source}  ${type}  `
  const indent = Bun.stringWidth(head)
  const columns = options.columns ?? terminalColumns()
  const width = columns === undefined ? undefined : columns - indent
  const summary = summarize(event, color)
  const body =
    width === undefined || width < MIN_WRAP_WIDTH
      ? summary
      : Bun.wrapAnsi(summary, width, { hard: true })
          .split("\n")
          .join(`\n${" ".repeat(indent)}`)
  return `${head}${body}\n`
}
