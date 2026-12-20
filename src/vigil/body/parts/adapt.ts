import { Effect } from "effect"
import type { ToolHandler, ToolResult } from "../computer/app"

/**
 * Part code is untrusted and speaks loosely: a tool handler may hand back a
 * plain value, a promise, or an Effect. The host adapts all three to one await,
 * so a part cannot gain concurrency by *returning* something the world did not
 * ask for - the world decides how it runs.
 */
export const settlePartResult = async (value: unknown): Promise<unknown> => {
  if (Effect.isEffect(value)) {
    // A part's effect has no requirements the host does not already provide.
    return await Effect.runPromise(value as Effect.Effect<unknown, unknown, never>)
  }
  return await value
}

/** The Effect-shaped face of a part handler, whatever it really returns. */
export const adaptPartHandler =
  (handler: (input: unknown, context: Parameters<ToolHandler>[1]) => unknown): ToolHandler =>
  (input, context) => {
    const outcome = handler(input, context)
    return Effect.isEffect(outcome)
      ? (outcome as Effect.Effect<ToolResult>)
      : Effect.promise(async () => (await settlePartResult(outcome)) as ToolResult)
  }
