import { Effect, type Scope } from "effect"
import { join } from "node:path"
import { fileAmazonWorld, makeAmazonApp, type AmazonWorld } from "../../vigil/body/computer/apps/amazon"
import { makeCalculatorApp } from "../../vigil/body/computer/apps/calculator"
import { makeClockApp } from "../../vigil/body/computer/apps/clock"
import { makeChatApp, storedChatLog, type ChatLog } from "../../vigil/body/computer/apps/chat"
import { makeNotesApp, storedNotes, type NotesStore } from "../../vigil/body/computer/apps/notes"
import { makeComputer, type Computer, type ComputerState } from "../../vigil/body/computer/computer"
import { defaultLimitRules, makeLimits, storedLimitCounters, type Limits } from "../../vigil/body/computer/limits"
import type { PartsBody } from "../../vigil/body/parts/loader"
import type { Memory } from "../../vigil/mind/memory/store/memory"
import { TIME_BELIEF_STATE_KEY, beliefFromClock, encodeTimeBelief } from "../../vigil/mind/rhythm/daylight"
import { readJsonState } from "../../shared/read"
import type { EventLog } from "../logging/event-log"
import { makeChatHub, type Bus, type ChatHub } from "../services/chat/bus"
import { makeOrderStatusFeed, watchOrderStatus, type OrderStatusFeed } from "../services/orders/watcher"

export const COMPUTER_STATE_KEY = "computer"

const readComputerState = (memory: Memory): Partial<ComputerState> | undefined => {
  const parsed = readJsonState(memory, COMPUTER_STATE_KEY)
  if (parsed === null) return undefined
  return {
    ...(typeof parsed.powered === "boolean" ? { powered: parsed.powered } : {}),
    ...(typeof parsed.access === "boolean" ? { access: parsed.access } : {}),
    ...(typeof parsed.notifications === "boolean" ? { notifications: parsed.notifications } : {}),
    ...(Array.isArray(parsed.discovered)
      ? { discovered: parsed.discovered.filter((name): name is string => typeof name === "string") }
      : {}),
  }
}

/**
 * The room's external world, assembled: one computer with its apps, the
 * chat bus both halves of the chat share, the order-status feed the builder's
 * files are watched through, and the limits that are the room's physics.
 *
 * Nothing here knows about the tick loop: the harness hands in the mind and the
 * body, and gets back the machine it acts through.
 */

export interface RoomComputer {
  readonly computer: Computer
  readonly bus: Bus
  readonly chatLog: ChatLog
  readonly notes: NotesStore
  readonly amazonWorld: AmazonWorld
  readonly orderFeed: OrderStatusFeed
  readonly limits: Limits
}

export interface AssembleComputerOptions {
  readonly log: EventLog
  readonly memory: Memory
  readonly roomId: string
  readonly worldDir: string
  /** The body parts are attached to; the Amazon app reads and wears them. */
  readonly parts: PartsBody
  /** Optional shared world chat hub (used when Dark boots multiple rooms together). */
  readonly hub?: ChatHub
  /** Identity this room joins the chat under; defaults to `"Vigil"`. */
  readonly chatName?: string
  /**
   * Whether the Amazon app and its order feed exist in this room. Defaults to
   * true for direct callers; the Dark world passes its own setting (off by
   * default) so the fulfillment service can be left out entirely.
   */
  readonly amazon?: boolean
}

export const assembleComputer = (
  options: AssembleComputerOptions,
): Effect.Effect<RoomComputer, never, Scope.Scope> =>
  Effect.gen(function* () {
    // Counters are the room's physics and live in its database: a restart
    // must not refund today's orders or cooldowns. A damaged counter is
    // refused and reported, never silently reset to a fresh quota.
    const limits = makeLimits(defaultLimitRules, storedLimitCounters(options.memory), {
      onCorrupt: (key, raw) =>
        options.log.emit({
          type: "limits.corrupt",
          source: "world",
          data: { key, raw: raw.slice(0, 200) },
        }),
    })
    const hub =
      options.hub ??
      (yield* makeChatHub({
        onDrop: ({ to, message }) =>
          options.log.emit({
            type: "chat.drop",
            source: "world",
            data: { to, from: message.from, text: message.text },
          }),
      }))
    const bus = yield* hub.join(options.chatName ?? "Vigil")
    const chatLog = storedChatLog(options.memory)
    const notes = storedNotes(options.memory)
    const roomDir = join(options.worldDir, "rooms", options.roomId)
    const ordersDir = join(roomDir, "orders")
    const amazonWorld = fileAmazonWorld({
      ordersDir,
      inventoryDir: join(roomDir, "inventory"),
    })

    const computer = makeComputer({
      apps: [
        makeCalculatorApp(),
        makeNotesApp({ store: notes }),
        makeChatApp({ bus, from: options.chatName ?? "Vigil", limits, log: chatLog }),
        // Looking at the clock is the one exact time: the look corrects the
        // sense of elapsed time that every beat carries vaguely.
        makeClockApp({
          onRead: (reading) =>
            options.memory.writeState(TIME_BELIEF_STATE_KEY, encodeTimeBelief(beliefFromClock(reading.beat))),
        }),
        ...(options.amazon ?? true
          ? [makeAmazonApp({ world: amazonWorld, room: options.roomId, parts: options.parts, limits })]
          : []),
      ],
      initialState: readComputerState(options.memory),
      onStateChange: (state) => options.memory.writeState(COMPUTER_STATE_KEY, JSON.stringify(state)),
      onCall: (record) =>
        options.log.emit({ type: "computer.call", source: "vigil", data: { ...record } }),
      onRefuse: (refusal) =>
        options.log.emit({ type: "computer.app.refused", source: "vigil", data: { ...refusal } }),
    })

    // The order-status feed: instant fs.watch + lossless delivery gated on
    // amazon availability and notifications being enabled. No Amazon app means
    // no orders to watch.
    const orderFeed = yield* makeOrderStatusFeed()
    if (options.amazon ?? true) {
      yield* watchOrderStatus({
        source: { listOrders: () => amazonWorld.listOrders() },
        feed: orderFeed,
        watchDir: ordersDir,
        store: options.memory,
        canDeliver: () =>
          Effect.sync(
            () => computer.power() && computer.discovered().includes("amazon") && computer.notifications(),
          ),
      }).pipe(Effect.forkScoped)
    }

    return { computer, bus, chatLog, notes, amazonWorld, orderFeed, limits }
  })
