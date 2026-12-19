import { Deferred, Effect, Ref } from "effect"
import type { Computer } from "../computer/computer"
import { toolJsonSchema, type WorldTime } from "../computer/app"
import { asNumber, asRecord, asText } from "../shared/read"
import { clamp } from "../shared/text"
import {
  TickError,
  type RestInput,
  type TickTool,
  type TickTools,
  type ToolCall,
  type ToolExecute,
  type ToolOutcome,
  type ToolSpec,
} from "./ports"

export const REST_TOOL_NAME = "rest"

/** What rest must say every tick: the journal, a note to the future self and the focus. */
export const REQUIRED_REST_FIELDS = ["journal", "note", "focus"] as const

/** The one tool every turn has: the way out. */
export const restTool: ToolSpec = {
  name: REST_TOOL_NAME,
  description:
    "End this turn of your life. It always carries three things: what happened in your journal, a note to your future self, and what you will focus on next.",
  parameters: toolJsonSchema([
    {
      name: "journal",
      type: "string",
      description: "What happened, as I would tell it to myself later.",
      required: true,
    },
    { name: "note", type: "string", description: "A note to my future self: what to remember.", required: true },
    { name: "focus", type: "string", description: "What I will attend to next.", required: true },
    { name: "importance", type: "number", description: "1..10, how much this episode mattered." },
    { name: "valence", type: "number", description: "-1..1, how this felt." },
  ]),
}

/** Everything one bounded turn is made of. */
export interface TickToolsOptions {
  /** Tool calls one turn may make, rest included. */
  readonly maxToolCalls: number
  /** The turn's extra tools beyond rest (goal keeping, the self, ...). */
  readonly extras?: readonly TickTool[]
  /** The room's computer, if this body has one: its apps are tools too. */
  readonly computer?: Computer
  /** Where this beat stands, for the computer's quotas and cooldowns. */
  readonly at?: WorldTime
  /**
   * Checked before rest is accepted. Returning an outcome refuses the rest
   * (the model sees why and may keep working); null lets it through.
   */
  readonly restGuard?: () => ToolOutcome | null
}

/** Where rest's note to the future self lands in semantic memory. */
export const SELF_NOTE_SUBJECT = "note to my future self"

/** Read rest's arguments defensively: a model may hand us anything. */
export const parseRestInput = (input: unknown): RestInput => {
  const record = asRecord(input) ?? {}
  const journal = asText(record.journal)
  const note = asText(record.note)
  const focus = asText(record.focus)
  const importance = asNumber(record.importance)
  const valence = asNumber(record.valence)
  return {
    ...(journal === undefined ? {} : { journal }),
    ...(note === undefined ? {} : { note }),
    ...(focus === undefined ? {} : { focus }),
    ...(importance === undefined ? {} : { importance: clamp(importance, 1, 10) }),
    ...(valence === undefined ? {} : { valence: clamp(valence, -1, 1) }),
  }
}

/** What a rest is missing: closure is enforced, not hoped for. */
export const missingRestFields = (rest: RestInput): readonly string[] =>
  REQUIRED_REST_FIELDS.filter((field) => rest[field] === undefined)

/** The refusal a rest with holes earns: it says what is missing and nothing more. */
export const restRefusal = (missing: readonly string[]): ToolOutcome => ({
  content: `A rest carries all three: ${REQUIRED_REST_FIELDS.join(", ")}. Still missing: ${missing.join(", ")}.`,
  isError: true,
})

/**
 * The tools and closing state of one bounded turn.
 *
 * Every call counts against the budget, including rest: the turn is hard-capped,
 * not merely advised. Rest can win once; a second rest is refused. When the cap
 * is crossed the turn is aborted with a `TickError` instead of being allowed to
 * speculate forever.
 *
 * Beyond rest, the tools are the turn's extras (parts that act, like the
 * self-model) and exactly the computer's registered tools: what has been
 * discovered by this beat, no more.
 */
export const makeTickTools = (options: TickToolsOptions): Effect.Effect<TickTools> =>
  Effect.gen(function* () {
    const rest = yield* Deferred.make<RestInput>()
    const aborted = yield* Deferred.make<TickError>()
    const calls = yield* Ref.make(0)
    const extras = options.extras ?? []

    const specs: ToolSpec[] = [
      restTool,
      ...extras.map((tool) => tool.spec),
      ...(options.computer?.tools() ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: toolJsonSchema(tool.fields),
      })),
    ]

    const execute: ToolExecute = (call: ToolCall) =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(calls, (made) => made + 1)
        if (count > options.maxToolCalls) {
          const error = new TickError({
            reason: "budget",
            message: `This turn is capped at ${options.maxToolCalls} tool calls.`,
          })
          yield* Deferred.succeed(aborted, error)
          return yield* error
        }
        const extra = extras.find((tool) => tool.spec.name === call.name)
        if (extra !== undefined) return yield* extra.execute(call)
        if (call.name !== REST_TOOL_NAME) {
          const computer = options.computer
          if (computer === undefined || !computer.tools().some((tool) => tool.name === call.name)) {
            return yield* new TickError({
              reason: "unknown-tool",
              message: `There is no tool named "${call.name}".`,
            })
          }
          return yield* computer
            .invoke(call, {
              at: options.at ?? { beat: 0, day: "1970-01-01", wall: new Date(0).toISOString() },
              ...(call.cancel === undefined ? {} : { cancel: call.cancel }),
              ...(call.progress === undefined ? {} : { progress: call.progress }),
            })
            .pipe(
              Effect.mapError((error) =>
                error.reason === "cancelled"
                  ? new TickError({ reason: "cancelled", message: error.message })
                  : new TickError({ reason: "unknown-tool", message: error.message }),
              ),
            )
        }
        if (yield* Deferred.isDone(rest)) {
          return { content: "You have already rested this turn.", isError: true } satisfies ToolOutcome
        }
        const refused = options.restGuard?.() ?? null
        if (refused !== null) return refused
        const parsed = parseRestInput(call.input)
        const missing = missingRestFields(parsed)
        if (missing.length > 0) return restRefusal(missing)
        yield* Deferred.succeed(rest, parsed)
        return { content: "You rest." } satisfies ToolOutcome
      })

    return { specs, execute, rest, aborted, calls: Ref.get(calls) }
  })
