import { Effect } from "effect"
import type { Bus } from "../../world/chat"
import {
  contentField,
  describeApp,
  ok,
  refuse,
  type App,
  type ToolDefinition,
} from "../app"
import type { Limits } from "../limits"

/**
 * Chat: the only channel to another room.
 *
 * The app is the actuator half of the bus - it speaks through the same
 * transport the chat sense listens on. In v0.1 the transport loops back inside
 * this room; a shared chat server can replace it without changing this app.
 */

/** Longest message the chat carries. */
export const MAX_MESSAGE_CHARS = 1_000

export interface ChatOptions {
  /** The bus to speak on: the same one the chat sense hears. */
  readonly bus: Bus
  /** Who is speaking: the Vigil's name. */
  readonly from: string
  readonly limits: Limits
}

export const makeChatApp = (options: ChatOptions): App => {
  const send: ToolDefinition = {
    name: "chat.send",
    description: "Send a message to the chat other rooms can hear.",
    fields: [{ name: "text", type: "string", description: "What to say.", required: true }],
    handler: (input, context) =>
      Effect.gen(function* () {
        const text = contentField(input, "text")
        if (text === undefined) return refuse("I need something to say.")
        if (text.length > MAX_MESSAGE_CHARS) return refuse(`A message carries at most ${MAX_MESSAGE_CHARS} characters.`)
        const decision = options.limits.check("chat.send", context.at)
        if (!decision.allowed) return refuse(decision.message)
        yield* options.bus.send({ from: options.from, text })
        options.limits.consume("chat.send", context.at)
        return ok("I said it.")
      }),
  }

  const help: ToolDefinition = {
    name: "chat.help",
    description: "What the chat can do.",
    handler: () =>
      Effect.sync(() => ok(describeApp({ name: "chat", summary: "talking to other rooms", tools: [send, help] }))),
  }

  return {
    name: "chat",
    summary: "talking to other rooms",
    tools: [send, help],
    capacity: (at) => {
      const view = options.limits.view("chat.send", at)
      const left = view.remaining === null ? "unlimited" : `${view.remaining} of ${view.limit}`
      return `chat: ${left} messages left today${view.readyInBeats > 0 ? `, ready in ${view.readyInBeats} beats` : ""}`
    },
  }
}
