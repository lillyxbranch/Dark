import { Deferred, Effect, Ref } from "effect"
import type { Computer } from "../../body/computer/computer"
import { toolJsonSchema, type WorldTime } from "../../body/computer/app"
import {
  TickError,
  type TickTool,
  type TickTools,
  type ToolCall,
  type ToolExecute,
  type ToolSpec,
  type TurnAction,
} from "./ports"

/**
 * Where the autonomic lingering thought from the last beat lives in harness
 * state. It is a thought, not a belief: it is never a note, never recalled or
 * linked, and the beat after it is read lets it go.
 */
export const LINGER_STATE_KEY = "linger"

/**
 * The subject old linger notes were filed under. Kept only so those notes can
 * be set aside: the lingering thought itself no longer lives in memory.
 */
export const LINGER_NOTE_SUBJECT = "still on my mind"

/**
 * How far past the soft cap a turn may still run before it is aborted as
 * runaway: the model is told to pause at the cap, and only ignores it at its
 * peril.
 */
export const RUNAWAY_TOOL_SLACK = 5

/** Everything one bounded turn's external tool surface is made of. */
export interface TickToolsOptions {
  /** Tool calls one turn may make before it is gently told to pause. */
  readonly maxToolCalls: number
  /** Extra external tools beyond the computer (e.g. test fixtures). */
  readonly extras?: readonly TickTool[]
  /** The room's computer, if this body has one: its discovered apps are the only tools. */
  readonly computer?: Computer
  /** Where this beat stands, for the computer's quotas and cooldowns. */
  readonly at?: WorldTime
}

/**
 * The turn's external tool surface: purely the computer's discovered tools
 * (plus any test extras). No internal brain-CRUD tools exist here.
 */
export const makeTickTools = (options: TickToolsOptions): Effect.Effect<TickTools> =>
  Effect.gen(function* () {
    const aborted = yield* Deferred.make<TickError>()
    const calls = yield* Ref.make(0)
    const actions = yield* Ref.make<readonly TurnAction[]>([])
    const extras = options.extras ?? []

    const currentSpecs = (): readonly ToolSpec[] => [
      ...extras.map((tool) => tool.spec),
      ...(options.computer?.tools() ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: toolJsonSchema(tool.fields),
      })),
    ]

    const record = (name: string, input: unknown, result: string, isError = false): Effect.Effect<void> =>
      Ref.update(actions, (prev) => [...prev, { name, input, result, ...(isError ? { isError: true } : {}) }])

    const hardLimit = options.maxToolCalls + RUNAWAY_TOOL_SLACK

    const execute: ToolExecute = (call: ToolCall) =>
      Effect.gen(function* () {
        const count = yield* Ref.updateAndGet(calls, (made) => made + 1)
        if (count > hardLimit) {
          const error = new TickError({
            reason: "budget",
            message: "I have done as much as this moment holds.",
          })
          yield* Deferred.succeed(aborted, error)
          return yield* error
        }
        if (count > options.maxToolCalls) {
          const message = "I have done enough for this moment; I should pause here."
          yield* record(call.name, call.input, message, true)
          return { content: message, isError: true }
        }
        const extra = extras.find((tool) => tool.spec.name === call.name)
        if (extra !== undefined) {
          const outcome = yield* extra.execute(call)
          yield* record(
            call.name,
            call.input,
            outcome.content ?? (outcome.output === undefined ? "Done." : JSON.stringify(outcome.output)),
            outcome.isError === true,
          )
          return outcome
        }
        const computer = options.computer
        if (computer === undefined || !computer.tools().some((tool) => tool.name === call.name)) {
          const error = new TickError({
            reason: "unknown-tool",
            message: `There is nothing here called "${call.name}".`,
          })
          yield* record(call.name, call.input, error.message, true)
          return yield* error
        }
        const outcome = yield* computer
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
            Effect.tapError((error) => record(call.name, call.input, error.message, true)),
          )
        yield* record(call.name, call.input, outcome.content, outcome.isError === true)
        return outcome
      })

    return {
      get specs() {
        return currentSpecs()
      },
      execute,
      aborted,
      calls: Ref.get(calls),
      actions: Ref.get(actions),
    }
  })
