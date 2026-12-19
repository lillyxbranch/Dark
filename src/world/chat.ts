import { Effect, Queue, Stream } from "effect"

/** How many messages may wait on the bus before the sender has to wait too. */
export const BUS_CAPACITY = 64

/**
 * One message on the bus, as JSON: who said it and what they said.
 *
 * Identity is the sender's name - there is no other id on the wire.
 */
export interface BusMessage {
  readonly from: string
  readonly text: string
}

/**
 * The bus seam: the chat's Sense/Actuator pair in one transport-agnostic
 * interface.
 *
 * `incoming` is the sense side - everything said on the bus, in order;
 * `send` is the actuator side - saying something. In v0.1 the transport loops
 * back inside one room; a shared chat server can implement this same interface
 * later so many rooms talk without either side changing.
 */
export interface Bus {
  readonly incoming: Stream.Stream<BusMessage>
  readonly send: (message: BusMessage) => Effect.Effect<void>
}

/** A bus that keeps what was said, so the room (and a test) can read it back. */
export interface LoopbackBus extends Bus {
  /** Every message said on the bus, in order. */
  readonly said: () => readonly BusMessage[]
}

/**
 * The v0.1 transport: what is said in this room is heard in this room.
 *
 * It is a bounded queue, not a pub/sub: what was said before anyone listened
 * is still waiting, and a full bus makes the sender wait instead of dropping a
 * message. Swapping in another transport (a shared chat server) changes only
 * this implementation, never the sense or the actuator.
 */
export const makeLoopbackBus = (capacity: number = BUS_CAPACITY): Effect.Effect<LoopbackBus> =>
  Effect.gen(function* () {
    const messages = yield* Queue.bounded<BusMessage>(capacity)
    const said: BusMessage[] = []
    return {
      incoming: Stream.fromQueue(messages),
      send: (message) =>
        Effect.sync(() => {
          said.push(message)
        }).pipe(Effect.andThen(Queue.offer(messages, message)), Effect.asVoid),
      said: () => said,
    }
  })
