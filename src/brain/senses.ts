import { Effect, Stream, type Scope } from "effect"
import type { Computer } from "../world/computer"
import type { BusMessage } from "../world/chat"
import type { OrderStatusChange } from "../world/orders"
import type { Inbox } from "./inbox"

/**
 * The sense side of the room's computer: what reaches me from outside.
 *
 * The clock is a sense too, but not an inbox one: time is intrinsic, carried
 * into every tick by the world port (world beat, local beat, age), so it is
 * never queued behind anything else.
 */

export type SenseName = "chat" | "order-status"

/** What a sense may ask the computer: can I hear this app right now? */
export interface ComputerAvailability {
  readonly appAvailable: Computer["appAvailable"]
  readonly notificationsEnabled: Computer["notificationsEnabled"]
}

/** One thing one sense perceived, ready for the inbox. */
export interface PerceivedInput {
  readonly sense: SenseName
  readonly text: string
}

/** A running sense: a stream of perceived inputs. */
export interface Sense {
  readonly name: SenseName
  readonly inputs: Stream.Stream<PerceivedInput>
}

/** How a perceived input is lived: as text, not as harness metadata. */
export const perceivedText = (input: PerceivedInput): string => input.text

export const chatInput = (message: BusMessage): PerceivedInput => ({
  sense: "chat",
  text: `${message.from}: ${message.text}`,
})

export const orderStatusInput = (change: OrderStatusChange): PerceivedInput => ({
  sense: "order-status",
  text: `order ${change.orderId}: ${change.status}${change.note === undefined ? "" : ` - ${change.note}`}`,
})

/**
 * Chat from other Vigils. I hear it only through a working chat app: the
 * computer on and the app discovered - messages arriving before that are not
 * perceived at all. The messages are the same bus the chat app speaks on.
 */
export const chatSense = (messages: Stream.Stream<BusMessage>, computer: ComputerAvailability): Sense => ({
  name: "chat",
  inputs: messages.pipe(
    Stream.filterEffect(() => computer.appAvailable("chat")),
    Stream.map(chatInput),
  ),
})

/**
 * Order-status changes are notifications: they reach me only when I have
 * enabled notifications (off by default) and the Amazon app is available.
 */
export const orderStatusSense = (
  changes: Stream.Stream<OrderStatusChange>,
  computer: ComputerAvailability,
): Sense => ({
  name: "order-status",
  inputs: changes.pipe(
    Stream.filterEffect(() =>
      Effect.zipWith(
        computer.appAvailable("amazon"),
        computer.notificationsEnabled(),
        (available, notified) => available && notified,
      ),
    ),
    Stream.map(orderStatusInput),
  ),
})

/**
 * Attach senses to the inbox for the life of the scope: everything a sense
 * perceives is offered, in order, and backpressure (not dropping) handles a
 * full inbox.
 */
export const startSenses = (
  senses: Iterable<Sense>,
  inbox: Inbox<PerceivedInput>,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.forEach(
    senses,
    (sense) =>
      sense.inputs.pipe(
        Stream.runForEach((input) => inbox.offer(input)),
        Effect.forkScoped,
        Effect.asVoid,
      ),
    { discard: true },
  )
