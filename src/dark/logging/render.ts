import { homedir } from "node:os"
import { oneLine } from "../../shared/text"
import type { EventEnvelope, VigilEvent } from "./event"

const pad = (value: number, width = 2): string => String(value).padStart(width, "0")

/** `HH:mm:ss.SSS` in UTC from an ISO timestamp, matching the JSONL clock. */
export const clockTime = (iso: string): string => {
  const date = new Date(iso)
  return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}.${pad(date.getUTCMilliseconds(), 3)}`
}

/** Whether the readable tail should use color: an interactive terminal, without NO_COLOR. */
export const colorsAvailable = (): boolean => Boolean(process.stderr.isTTY) && (process.env.NO_COLOR ?? "") === ""

const RESET = "\x1b[0m"

/** Pad `text` to `width` terminal columns: wide characters and ANSI codes count as displayed. */
export const padColumns = (text: string, width: number): string =>
  `${text}${" ".repeat(Math.max(0, width - Bun.stringWidth(text)))}`

/** Narrower than this and wrapping hurts more than it helps. */
const MIN_WRAP_WIDTH = 20

/** The width of the kind column, wide enough for the longest kind we emit. */
const KIND_WIDTH = 12

/** The terminal width the readable tail wraps to, when the stderr stream reports one. */
const terminalColumns = (): number | undefined => (process.stderr as { columns?: number }).columns

/** Paint `text` with a CSS color name when color is enabled (Bun's native ANSI support). */
const paint = (text: string, color: string | undefined, enabled: boolean): string => {
  if (!enabled || !color) return text
  const code = Bun.color(color, "ansi") || Bun.color(color, "ansi-16")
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
  const text = `${key}=${oneLine(String(value), 80)}`
  if (key === "ok") return paint(text, value === true ? "green" : "red", color)
  return text
}

const number = (data: Readonly<Record<string, unknown>>, key: string, digits = 0): string =>
  typeof data[key] === "number" ? (data[key] as number).toFixed(digits) : String(data[key] ?? "-")

/** A duration as the tail reads it: milliseconds under a second, seconds above. */
export const durationText = (ms: number): string =>
  ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`

/** The envelope as the tail's short locator: `room-01 t5 b2`. */
export const envelopeTag = (envelope: EventEnvelope | undefined): string => {
  if (envelope === undefined) return ""
  return [
    ...(envelope.room === undefined ? [] : [envelope.room]),
    ...(envelope.tick === undefined ? [] : [`t${envelope.tick}`]),
    ...(envelope.boot === undefined ? [] : [`b${envelope.boot}`]),
  ].join(" ")
}

/** The short word an event is known by: `vigil.tick.failed` -> `tick failed`. */
export const kindOf = (type: string): string => type.replace(/^(vigil|computer)\./, "").replaceAll(".", " ")

/** A path as a human reads it: the home directory becomes `~`. */
export const shortPath = (path: string): string => {
  const home = homedir()
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** A readable drives line: `survival 0.50 · energy 0.90 · ...`. */
const drivesLine = (drives: unknown): string | undefined => {
  if (!drives || typeof drives !== "object") return undefined
  const entries = Object.entries(drives)
  if (entries.length === 0) return undefined
  return entries.map(([name, level]) => `${name} ${typeof level === "number" ? level.toFixed(2) : String(level)}`).join(" · ")
}

/** What one event says: a headline, and detail lines that belong under it. */
interface Block {
  readonly headline: string
  readonly details: readonly string[]
}

const identityBlock = (event: VigilEvent, color: boolean): Block => {
  const card = event.data as { name?: unknown; nature?: unknown; world?: unknown; drives?: unknown }
  const world =
    card.world && typeof card.world === "object"
      ? (card.world as { name?: unknown; description?: unknown; facts?: unknown })
      : undefined
  const facts = Array.isArray(world?.facts) ? world.facts.map((fact) => `· ${oneLine(String(fact))}`) : []
  const drives = drivesLine(card.drives)
  return {
    headline: `${paint(String(card.name ?? "Vigil"), "magenta", color)} - ${oneLine(String(card.nature ?? "an autonomous entity"))}`,
    details: [
      ...(world ? [`world    ${String(world.name ?? "Dark")} - ${String(world.description ?? "")}`] : []),
      ...facts,
      ...(drives ? [`drives   ${drives}`] : []),
    ],
  }
}

const roomBlock = (event: VigilEvent): Block => {
  const data = event.data
  const detail = (label: string, key: string): string[] =>
    data[key] === undefined ? [] : [`${label.padEnd(9)} ${shortPath(String(data[key]))}`]
  return {
    headline: `${String(data.room ?? "-")} · capacity ${String(data.capacity ?? "-")}`,
    details: [
      ...detail("world", "world"),
      ...detail("data", "data"),
      ...detail("mind", "database"),
      ...detail("orders", "orders"),
      ...detail("inventory", "inventory"),
      ...(data.pid === undefined ? [] : [`${"pid".padEnd(9)} ${String(data.pid)}`]),
    ],
  }
}

const wokeBlock = (event: VigilEvent): Block => {
  const data = event.data
  if (data.firstBoot === true) {
    return { headline: "for the first time", details: [] }
  }
  const backlog = Number(data.backlog ?? 0)
  return {
    headline: [
      `after ${number(data, "missedBeats")} missed beats`,
      `${number(data, "lost")} lost`,
      `boot ${number(data, "boots")}`,
      ...(backlog > 0 ? [`backlog ${backlog}`] : []),
    ].join(" · "),
    details: [`world ${number(data, "worldBeats")} beats · lived ${number(data, "livedTicks")} ticks`],
  }
}

const breathBlock = (event: VigilEvent): Block => {
  const data = event.data
  const interval = typeof data.intervalMs === "number" ? `${Math.round(data.intervalMs / 1000)}s` : "-"
  return {
    headline: [
      `next in ${interval}`,
      `idle ${number(data, "idleBeats")}`,
      `spent ${number(data, "spent")}`,
      `left ${number(data, "energy", 2)}`,
      ...(data.day === undefined ? [] : [`day ${String(data.day)}`]),
    ].join(" · "),
    details: [],
  }
}

const importanceBlock = (event: VigilEvent): Block => {
  const data = event.data
  const imp = `${number(data, "importance")}/10 (${String(data.judgedBy ?? "-")})`
  const valence =
    typeof data.valence === "number"
      ? `${data.valence >= 0 ? "+" : ""}${data.valence.toFixed(2)}${
          data.valenceSource === undefined ? "" : ` (${String(data.valenceSource)})`
        }`
      : undefined
  const text = typeof data.text === "string" && data.text.trim().length > 0 ? oneLine(data.text, 120) : undefined
  return {
    headline: valence === undefined ? imp : `${imp} · valence ${valence}`,
    details: text === undefined ? [] : [text],
  }
}

const selfRevisedBlock = (event: VigilEvent): Block => {
  const data = event.data
  const text = typeof data.text === "string" && data.text.trim().length > 0 ? oneLine(data.text, 120) : undefined
  return {
    headline: `v${number(data, "version")}`,
    details: text === undefined ? [] : [text],
  }
}

const tickStartBlock = (event: VigilEvent): Block => {
  const data = event.data
  const attempt = typeof data.attempt === "number" && data.attempt > 1 ? ` · retry ${data.attempt}` : ""
  return {
    headline: `beat ${number(data, "beat")} · inputs ${number(data, "inputs")} · focus ${String(data.focus ?? "-")}${attempt}`,
    details: [],
  }
}

const tickBlock = (event: VigilEvent): Block => {
  const data = event.data
  const drives = drivesLine(data.drives)
  const effort =
    data.effort === undefined
      ? []
      : [`effort ${String(data.effort)}${data.effortSource === undefined ? "" : ` (${String(data.effortSource)})`}`]
  const cached = typeof data.cachedTokens === "number" && data.cachedTokens > 0 ? [`cached ${data.cachedTokens}`] : []
  const beat = typeof data.beat === "number" ? [`beat ${data.beat}`] : []
  const duration = typeof data.durationMs === "number" ? [durationText(data.durationMs)] : []
  const reasoning =
    typeof data.reasoningTokens === "number" && data.reasoningTokens > 0
      ? [`reasoning ${data.reasoningTokens}`]
      : []
  return {
    headline: [
      ...beat,
      ...duration,
      `calls ${number(data, "toolCalls")}`,
      `tokens ${number(data, "inputTokens")}/${number(data, "outputTokens")}`,
      ...reasoning,
      ...cached,
      String(data.episode ?? "-"),
      `focus ${String(data.focus ?? "-")}`,
      ...effort,
      `need ${number(data, "energy", 2)}`,
    ].join(" · "),
    details: drives ? [`drives   ${drives}`] : [],
  }
}

const callBlock = (event: VigilEvent, color: boolean): Block => {
  const call = event.data as { name?: unknown; input?: unknown; ok?: unknown; content?: unknown }
  const input = call.input && typeof call.input === "object" ? (call.input as { app?: unknown }) : undefined
  const label =
    call.name === "computer.open" && typeof input?.app === "string"
      ? `computer.open(${input.app})`
      : String(call.name ?? "call")
  return {
    headline: `${label}  ${paint(`ok=${String(call.ok === true)}`, call.ok === true ? "green" : "red", color)}`,
    details: call.content === undefined ? [] : [String(call.content)],
  }
}

const genericBlock = (event: VigilEvent, color: boolean): Block => ({
  headline: Object.entries(event.data)
    .filter(([, value]) => isPrimitive(value))
    .map(([key, value]) => field(key, value, color))
    .join(" · "),
  details: [],
})

const blockFor = (event: VigilEvent, color: boolean): Block => {
  switch (event.type) {
    case "vigil.identity":
      return identityBlock(event, color)
    case "vigil.room":
      return roomBlock(event)
    case "vigil.woke":
      return wokeBlock(event)
    case "vigil.breath":
      return breathBlock(event)
    case "vigil.importance":
      return importanceBlock(event)
    case "vigil.self.revised":
      return selfRevisedBlock(event)
    case "vigil.tick.start":
      return tickStartBlock(event)
    case "vigil.tick":
      return tickBlock(event)
    case "computer.call":
      return callBlock(event, color)
    default:
      return genericBlock(event, color)
  }
}

/**
 * The compact, human part of a tail block: what the event is about.
 * Special cases make the harness's own events read like sentences.
 */
export const summarize = (event: VigilEvent, color = false): string => blockFor(event, color).headline

/** One event as a single JSONL line. */
export const renderJsonl = (event: VigilEvent): string => `${JSON.stringify(event)}\n`

/** Options for one readable tail block. */
export interface TailOptions {
  readonly color?: boolean
  /** Terminal width to wrap to; defaults to stderr's width when it has one. */
  readonly columns?: number
}

/**
 * One event as a readable block: a header line (time, kind, headline), then
 * indented details. Everything wraps at the terminal width when one is known;
 * ANSI codes survive the wrap.
 */
export const renderTail = (event: VigilEvent, options: TailOptions = {}): string => {
  const color = options.color ?? colorsAvailable()
  const columns = options.columns ?? terminalColumns()
  const kind = paint(padColumns(kindOf(event.type), KIND_WIDTH), typeColor(event.type), color)
  const tag = envelopeTag(event.envelope)
  const where = tag === "" ? "" : `${paint(tag, "gray", color)}  `
  const head = `${paint(clockTime(event.ts), "gray", color)}  ${kind}  ${where}`
  const indent = " ".repeat(Bun.stringWidth(head))

  const wrap = (text: string): string => {
    const width = columns === undefined ? undefined : columns - Bun.stringWidth(indent)
    if (width === undefined || width < MIN_WRAP_WIDTH) return text
    return Bun.wrapAnsi(text, width, { hard: true }).split("\n").join(`\n${indent}`)
  }

  const { headline, details } = blockFor(event, color)
  const lines = [`${head}${wrap(headline)}`]
  for (const detail of details) lines.push(`${indent}${wrap(detail)}`)
  return `${lines.join("\n")}\n`
}
