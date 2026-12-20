import { Effect } from "effect"
import type { Moment } from "../../src/vigil/mind/rhythm/moment"
import type { Clock, Model, ModelTurn, TokenUsage, ToolCall, World } from "../../src/vigil/mind/tick/ports"

/** One scripted model step: either it calls tools and the turn continues, or it speaks and the turn ends. */
export type ScriptStep =
  | { readonly calls: readonly ToolCall[] }
  | { readonly text: string }

export interface ScriptedModel extends Model {
  /** Every turn the model was asked to run, in order - the seam's observable input. */
  readonly turns: readonly ModelTurn[]
}

/**
 * A model with a script: it plays the steps in order, executing tool calls
 * through the turn the harness handed it, exactly as an agent loop would.
 */
export const scriptedModel = (...steps: readonly ScriptStep[]): ScriptedModel => {
  const turns: ModelTurn[] = []
  return {
    turns,
    turn: (input) =>
      Effect.gen(function* () {
        turns.push(input)
        const spoken: string[] = []
        for (const step of steps) {
          if (!("calls" in step)) {
            spoken.push(step.text)
            return { text: spoken.join("\n\n") }
          }
          for (const call of step.calls) yield* input.tools.execute(call)
        }
        return spoken.length > 0 ? { text: spoken.join("\n\n") } : {}
      }),
  }
}

export const fixedWorld = (moment: Moment): World => ({
  moment: () => Effect.succeed(moment),
})

/** The same model, reporting what a turn spent: for ticks that must carry usage out. */
export const reportingUsage = (model: Model, usage: TokenUsage): Model => ({
  turn: (input) => Effect.map(model.turn(input), (report) => ({ ...report, usage })),
})

export const fixedClock = (date: Date): Clock => ({
  now: () => Effect.succeed(date),
})
