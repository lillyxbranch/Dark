import { Effect } from "effect"
import {
  contentField,
  describeApp,
  ok,
  refuse,
  type App,
  type ToolDefinition,
  type WorldTime,
} from "../app"
import type { Limits } from "../limits"

/**
 * Chat: the only channel to another room.
 *
 * In v0.1 no other room is connected, so the bus loops back inside this one -
 * but the message is a real JSON message identified by the sender's name, and
 * a shared server can replace the transport without changing this app.
 */

export interface ChatMessage {
  readonly from: string
  readonly text: string
  readonly at: WorldTime
}

export interface ChatBus {
  readonly send: (message: ChatMessage) => Effect.Effect<void>
}

export interface LoopbackChat extends ChatBus {
  /** Every message sent, in order. */
  readonly messages: () => readonly ChatMessage[]
}

/** v0.1: the room talking to itself, through the same interface a bus would use. */
export const loopbackChat = (): LoopbackChat => {
  const sent: ChatMessage[] = []
  return {
    send: (message) =>
      Effect.sync(() => {
        sent.push(message)
      }),
    messages: () => sent,
  }
}

/** Longest message the chat carries. */
export const MAX_MESSAGE_CHARS = 1_000

export interface ChatOptions {
  readonly bus: ChatBus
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
        yield* options.bus.send({ from: options.from, text, at: context.at })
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
