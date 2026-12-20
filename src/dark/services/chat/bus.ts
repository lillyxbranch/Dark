import { Effect, Queue, Stream } from "effect"

/** How many messages one room may fall behind before its own copies start dropping. */
export const BUS_CAPACITY = 64

/**
 * One message on the bus, as JSON: who said it and what they said.
 *
 * `from` is bound by the hub when the room joins - a sender never supplies it,
 * so it cannot be spoofed.
 */
export interface BusMessage {
  readonly from: string
  readonly text: string
}

/**
 * One room's line on the hub: what other rooms said arrives on `incoming`,
 * and `send` says something as this room.
 */
export interface Bus {
  readonly incoming: Stream.Stream<BusMessage>
  readonly send: (text: string) => Effect.Effect<void>
}

/** A copy the hub had to drop because one room's queue was full. */
export interface DroppedMessage {
  readonly to: string
  readonly message: BusMessage
}

export interface ChatHubOptions {
  /** Messages each room's own queue holds; defaults to `BUS_CAPACITY`. */
  readonly capacity?: number
  /** Called for every copy dropped from a room that fell behind. */
  readonly onDrop?: (dropped: DroppedMessage) => void
}

/**
 * The world's chat: rooms join by name and every message is offered to every
 * other room through that room's own bounded queue.
 *
 * A room that is slow, or whose chat app is off, only ever drops its own
 * copies - it can never consume or block another room's, and a sender never
 * waits on anyone.
 */
export interface ChatHub {
  readonly join: (name: string) => Effect.Effect<Bus>
}

export const makeChatHub = (options: ChatHubOptions = {}): Effect.Effect<ChatHub> =>
  Effect.sync(() => {
    const capacity = options.capacity ?? BUS_CAPACITY
    const lines = new Map<string, Queue.Queue<BusMessage>>()

    return {
      join: (name) =>
        Effect.gen(function* () {
          const messages = yield* Queue.dropping<BusMessage>(capacity)
          lines.set(name, messages)
          return {
            incoming: Stream.fromQueue(messages),
            send: (text) =>
              Effect.gen(function* () {
                const message: BusMessage = { from: name, text }
                for (const [other, line] of lines) {
                  if (other === name) continue
                  const kept = yield* Queue.offer(line, message)
                  if (!kept) options.onDrop?.({ to: other, message })
                }
              }),
          }
        }),
    }
  })
