import type { Effect } from "effect"
import { asBoolean, asNumber, asRecord, asText } from "../../../shared/read"

/**
 * The computer's apps are Vigil's hands: the only way it acts on the world.
 *
 * Every actuator is a tool namespaced by its app (`calculator.compute`,
 * `amazon.request`, ...). Apps are not all present at boot - the computer must
 * be powered on and each app discovered - so the tool surface is a fact about
 * the current body, not a constant.
 */

export const APP_NAMES = ["calculator", "notes", "chat", "amazon", "clock", "computer"] as const

/** The names the room's own computer ships with; parts may extend them. */
export type AppName = (typeof APP_NAMES)[number]

/** Where the room's clocks stand: quotas reset by day, cooldowns count beats. */
export interface WorldTime {
  /** The room's local beat. */
  readonly beat: number
  /** The world's beat, when the room is told it; defaults to the local beat. */
  readonly worldBeat?: number
  /** `YYYY-MM-DD` by the room's own clock. */
  readonly day: string
  /** Wall clock, ISO timestamp. */
  readonly wall: string
  /**
   * The in-world time of day, `HH:MM`, when the room keeps a clock: dawn is
   * 06:00 and a day is `BEATS_PER_DAY` beats. Only the clock app shows it.
   */
  readonly timeOfDay?: string
}

/** What a running tool call may use. */
export interface ToolContext {
  readonly at: WorldTime
  /**
   * Completes when the call is cancelled. Racing it interrupts the work:
   * a tool that cannot be stopped would keep acting after nobody listens.
   */
  readonly cancel?: Effect.Effect<void>
  /** Progress for a long call, as the harness displays it. */
  readonly progress?: (update: Readonly<Record<string, unknown>>) => Effect.Effect<void>
}

/** What a tool hands back to the model. */
export interface ToolResult {
  readonly content: string
  /** The call was refused or failed; the model sees why and may try something else. */
  readonly isError?: boolean
}

/** One tool call as it happened, for the log. */
export interface CallRecord {
  readonly name: string
  readonly input: unknown
  readonly ok: boolean
  readonly content: string
}

/** One argument a tool takes, enough to render help and a JSON schema. */
export interface Field {
  readonly name: string
  readonly type: "string" | "number" | "boolean" | "object" | "string[]"
  readonly description: string
  readonly required?: boolean
  /** Closed set of values, when the argument is an enum. */
  readonly values?: readonly string[]
  /** What an object argument holds, when it has a known shape. */
  readonly properties?: readonly Field[]
}

export type ToolHandler = (input: unknown, context: ToolContext) => Effect.Effect<ToolResult>

/** One namespaced tool as the model sees it. */
export interface ToolDefinition {
  /** `<app>.<action>`, e.g. `amazon.request`. */
  readonly name: string
  readonly description: string
  readonly fields?: readonly Field[]
  readonly handler: ToolHandler
}

/** One app of the computer: a group of tools with a shared name and one-line nature. */
export interface App {
  /** The app's name: a built-in one, or the name of the part that brought it. */
  readonly name: string
  /** One line for the computer's app list. */
  readonly summary: string
  /** Every tool this app offers, its `help` included. */
  readonly tools: readonly ToolDefinition[]
  /** What is left to spend, as one line for the prompt: "orders left today: 2". */
  readonly capacity?: (at: WorldTime) => string
}

/** A call succeeded. */
export const ok = (content: string): ToolResult => ({ content })

/** A call was refused or failed: plain words, no lecture. */
export const refuse = (content: string): ToolResult => ({ content, isError: true })

/** Read a tool's arguments defensively: a model may hand us anything. */
export { asRecord }

/** A non-empty trimmed string argument, or undefined. */
export const textField = (input: unknown, name: string): string | undefined =>
  asText(asRecord(input)?.[name])

/** A string argument kept exactly as given (whitespace matters in prose), if it is not blank. */
export const contentField = (input: unknown, name: string): string | undefined => {
  const value = asRecord(input)?.[name]
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

export const numberField = (input: unknown, name: string): number | undefined =>
  asNumber(asRecord(input)?.[name])

export const booleanField = (input: unknown, name: string): boolean | undefined =>
  asBoolean(asRecord(input)?.[name])

/** A string list argument (or a single string, read as a list of one). */
export const stringListField = (input: unknown, name: string): string[] | undefined => {
  const value = asRecord(input)?.[name]
  if (typeof value === "string") return value.trim().length === 0 ? [] : [value.trim()]
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim())
}

/**
 * One field's JSON schema.
 *
 * The API's strict tool mode has rules: every object forbids unknown keys and
 * every property must be listed as required. So an optional argument is not
 * left out of `required` - it is made nullable instead, and an enum carries
 * `null` among its values.
 */
const fieldSchema = (field: Field): Record<string, unknown> => {
  const type = field.type === "string[]" ? "array" : field.type
  const optional = field.required !== true
  const schema: Record<string, unknown> = { type: optional ? [type, "null"] : type }
  if (field.type === "string[]") schema.items = { type: "string" }
  if (field.values !== undefined) schema.enum = optional ? [...field.values, null] : field.values
  if (field.type === "object") {
    const nested = strictObject(field.properties ?? [])
    schema.properties = nested.properties
    schema.required = nested.required
    schema.additionalProperties = false
  }
  schema.description = field.description
  return schema
}

/** A strict object schema: every property present in `properties` is required. */
const strictObject = (fields: readonly Field[]): Record<string, unknown> => {
  const properties: Record<string, unknown> = {}
  for (const field of fields) properties[field.name] = fieldSchema(field)
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false }
}

/** The JSON schema the harness sends for a tool's fields, ready for strict mode. */
export const toolJsonSchema = (fields: readonly Field[] = []): Record<string, unknown> => strictObject(fields)

/** Help for one argument, and everything an object argument holds, indented. */
const describeField = (field: Field, depth: number): readonly string[] => [
  `${"    ".repeat(depth)}${field.name} (${field.type}${field.required === true ? ", required" : ""})${
    field.values === undefined ? "" : ` one of ${field.values.join(" | ")}`
  } - ${field.description}`,
  ...(field.properties ?? []).flatMap((nested) => describeField(nested, depth + 1)),
]

/** Help for one tool: its name, what it does and every argument it takes. */
export const describeTool = (tool: ToolDefinition): readonly string[] => [
  `- ${tool.name}: ${tool.description}`,
  ...(tool.fields ?? []).flatMap((field) => describeField(field, 2)),
]

/** Help for one app: what it is and everything it can do, generated from its tools. */
export const describeApp = (app: App): string =>
  [`${app.name}: ${app.summary}`, ...app.tools.flatMap(describeTool)].join("\n")
