import { Effect } from "effect"
import type { Bus, BusMessage } from "../../../../dark/services/chat/bus"
import { asNumber, asRecord } from "../../../../shared/read"
import { clamp } from "../../../../shared/text"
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
 * Full-duplex: `chat.send` speaks on the bus, `chat.history` reads back the
 * persisted transcript, and incoming messages from others also arrive
 * automatically as `Chat:` perceptions in each turn.
 */

/** Longest message the chat carries. */
export const MAX_MESSAGE_CHARS = 1_000
/** Maximum transcript entries retained in the durable chat log. */
export const MAX_CHAT_HISTORY = 200
export const CHAT_STATE_KEY = "computer.chat"

export interface ChatEntry {
  readonly from: string
  readonly text: string
  readonly ts: string
}

export interface ChatLog {
  readonly append: (entry: ChatEntry) => void
  readonly recent: (limit?: number) => readonly ChatEntry[]
}

export const inMemoryChatLog = (maxEntries = MAX_CHAT_HISTORY): ChatLog => {
  let entries: ChatEntry[] = []
  return {
    append: (entry) => {
      entries = [...entries, entry].slice(-maxEntries)
    },
    recent: (limit = 20) => entries.slice(-clamp(Math.floor(limit), 1, 50)),
  }
}

/** Durable chat transcript backed directly by SQLite's `chat_messages` table. */
export const storedChatLog = (storage: {
  readonly appendChatMessage: (entry: ChatEntry) => void
  readonly recentChatMessages: (limit: number) => readonly ChatEntry[]
}): ChatLog => ({
  append: (entry) => storage.appendChatMessage(entry),
  recent: (limit = 20) => storage.recentChatMessages(clamp(Math.floor(limit), 1, 50)),
})

export interface ChatOptions {
  /** The bus to speak on: the same one the chat sense hears. */
  readonly bus: Bus
  /** Who is speaking: the Vigil's name. */
  readonly from: string
  readonly limits: Limits
  /** Optional durable transcript backing `chat.history`. */
  readonly log?: ChatLog
}

export const makeChatApp = (options: ChatOptions): App => {
  const log = options.log ?? inMemoryChatLog()

  const send: ToolDefinition = {
    name: "chat.send",
    description: "Send a message to the chat other rooms can hear.",
    fields: [{ name: "text", type: "string", description: "What to say.", required: true }],
    handler: (input, context) =>
      Effect.gen(function* () {
        const text = contentField(input, "text")
        if (text === undefined) return refuse("I need something to say.")
        if (text.length > MAX_MESSAGE_CHARS) return refuse(`A message carries at most ${MAX_MESSAGE_CHARS} characters.`)
        // Spend before speaking: the decision and the spend are one step, so
        // two interleaved sends can never both pass on the last allowance.
        const decision = options.limits.consumeIfAllowed("chat.send", context.at)
        if (!decision.allowed) return refuse(decision.message)
        yield* options.bus.send(text)
        log.append({ from: options.from, text, ts: context.at.wall })
        return ok("I said it.")
      }),
  }

  const history: ToolDefinition = {
    name: "chat.history",
    description: "Read recent messages sent or received in chat.",
    fields: [{ name: "limit", type: "number", description: "How many recent messages to show (1..50, default 20)." }],
    handler: (input) =>
      Effect.sync(() => {
        const record = asRecord(input) ?? {}
        const raw = asNumber(record.limit)
        const limit = raw === undefined ? 20 : clamp(Math.floor(raw), 1, 50)
        const entries = log.recent(limit)
        if (entries.length === 0) return ok("No messages in chat yet.")
        return ok(entries.map((entry) => `- [${entry.ts}] ${entry.from}: ${entry.text}`).join("\n"))
      }),
  }

  const help: ToolDefinition = {
    name: "chat.help",
    description: "What the chat can do.",
    handler: () =>
      Effect.sync(() =>
        ok(
          `${describeApp({ name: "chat", summary: "talking to other rooms", tools: [send, history, help] })}\n\nIncoming messages from others arrive automatically under Chat: when they speak, and are saved in chat.history.`,
        ),
      ),
  }

  return {
    name: "chat",
    summary: "talking to other rooms",
    tools: [send, history, help],
    capacity: (at) => {
      const view = options.limits.view("chat.send", at)
      const left = view.remaining === null ? "unlimited" : `${view.remaining} of ${view.limit}`
      return `chat: ${left} messages left today${view.readyInBeats > 0 ? `, ready in ${view.readyInBeats} beats` : ""}`
    },
  }
}

export type { BusMessage }
