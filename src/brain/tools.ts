import { Deferred, Effect, Ref } from "effect"
import {
  TickError,
  type RestInput,
  type TickTools,
  type ToolCall,
  type ToolExecute,
  type ToolOutcome,
  type ToolSpec,
} from "./ports"

export const REST_TOOL_NAME = "rest"

/** The one tool every turn has: the way out. */
export const restTool: ToolSpec = {
  name: REST_TOOL_NAME,
  description:
    "End this turn of your life. Record what happened in your journal, leave a note to your future self and say what you will focus on next.",
}

/** Any tool a turn may also use beyond rest: its description and behaviour. */
export interface TickTool {
  readonly spec: ToolSpec
  readonly execute: ToolExecute
}

/** Where rest's note to the future self lands in semantic memory. */
export const SELF_NOTE_SUBJECT = "note to my future self"

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

const asText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined

/** Read rest's arguments defensively: a model may hand us anything. */
export const parseRestInput = (input: unknown): RestInput => {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {}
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

/**
 * The tools and closing state of one bounded turn.
 *
 * Every call counts against the budget, including rest: the turn is hard-capped,
 * not merely advised. Rest can win once; a second rest is refused. When the cap
 * is crossed the turn is aborted with a `TickError` instead of being allowed to
 * speculate forever.
 */
export const makeTickTools = (maxToolCalls: number, extras: readonly TickTool[] = []): Effect.Effect<TickTools> =>
  Effect.gen(function* () {
    const rest = yield* Deferred.make<RestInput>()
    const aborted = yield* Deferred.make<TickError>()
    const calls = yield* Ref.make(0)

    const execute: ToolExecute = (call: ToolCall) =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(calls, (made) => made + 1)
        if (count > maxToolCalls) {
          const error = new TickError({
            reason: "budget",
            message: `This turn is capped at ${maxToolCalls} tool calls.`,
          })
          yield* Deferred.succeed(aborted, error)
          return yield* error
        }
        const extra = extras.find((tool) => tool.spec.name === call.name)
        if (extra !== undefined) return yield* extra.execute(call)
        if (call.name !== REST_TOOL_NAME) {
          return yield* new TickError({
            reason: "unknown-tool",
            message: `There is no tool named "${call.name}".`,
          })
        }
        if (yield* Deferred.isDone(rest)) {
          return { content: "You have already rested this turn.", isError: true } satisfies ToolOutcome
        }
        yield* Deferred.succeed(rest, parseRestInput(call.input))
        return { content: "You rest." } satisfies ToolOutcome
      })

    return { specs: [restTool, ...extras.map((tool) => tool.spec)], execute, rest, aborted, calls: Ref.get(calls) }
  })
