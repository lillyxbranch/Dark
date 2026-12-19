import { Effect, Queue, Stream } from "effect"

/** How many chat messages may wait for the chat sense. */
export const CHAT_CAPACITY = 64

/** One thing another Vigil said to me. Identity is the sender's name. */
export interface ChatMessage {
  readonly from: string
  readonly text: string
}

/**
 * The room's chat: the one channel between rooms, as a Sense/Actuator pair.
 *
 * In v0.1 the transport loops back inside the room; a shared server can
 * replace it later behind this same interface without the sense noticing.
 */
export interface Chat {
  /** Everything said to me, in order. One listener in v0.1: the chat sense. */
  readonly incoming: Stream.Stream<ChatMessage>
  /** Say something on the bus. */
  readonly say: (message: ChatMessage) => Effect.Effect<void>
}

export const makeChat = (capacity: number = CHAT_CAPACITY): Effect.Effect<Chat> =>
  Effect.gen(function* () {
    // A bounded queue, not a pub/sub: what was said before I listened is
    // still waiting, and a full bus makes the sender wait instead of dropping.
    const messages = yield* Queue.bounded<ChatMessage>(capacity)
    return {
      incoming: Stream.fromQueue(messages),
      say: (message) => Queue.offer(messages, message).pipe(Effect.asVoid),
    }
  })
