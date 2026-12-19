import { Effect, Stream, type Scope } from "effect"
import type { Computer } from "../world/computer"
import type { BusMessage } from "../world/chat"
import type { OrderStatusChange } from "../world/orders"
import type { Inbox } from "./inbox"
import type { InputJudgment, Subconscious } from "./subconscious"

/**
 * The sense side of the room's computer: what reaches me from outside.
 *
 * The clock is a sense too, but not an inbox one: time is intrinsic, carried
 * into every tick by the world port (world beat, local beat, age), so it is
 * never queued behind anything else.
 */

/**
 * What a sense is called: the two the room ships with, or the name of the part
 * that brought a new one.
 */
export type SenseName = "chat" | "order-status" | (string & {})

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

/** The part of the subconscious that decides whether an input may interrupt. */
export type InputJudge = Pick<Subconscious, "judgeInput">

/** What a broken judge falls back to: keep the input, wake on it. */
const WAKE_ANYWAY: InputJudgment = { interrupt: true, novelty: 0, importance: 5 }

/**
 * Attach senses to the inbox for the life of the scope: everything a sense
 * perceives is offered, in order, and backpressure (not dropping) handles a
 * full inbox.
 *
 * With a judge, every input is judged before it is offered: a salient input
 * wakes the heartbeat, a boring one is still queued and waits for the next
 * beat. Judgment never loses an input - a judge that breaks wakes anyway.
 */
export const startSenses = (
  senses: Iterable<Sense>,
  inbox: Inbox<PerceivedInput>,
  judge?: InputJudge,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.forEach(
    senses,
    (sense) =>
      sense.inputs.pipe(
        Stream.runForEach((input) =>
          Effect.gen(function* () {
            if (judge === undefined) return yield* inbox.offer(input)
            const judgment = yield* judge
              .judgeInput(input.text)
              .pipe(Effect.catchCause(() => Effect.succeed(WAKE_ANYWAY)))
            yield* inbox.offer(input, { wake: judgment.interrupt })
          }),
        ),
        Effect.forkScoped,
        Effect.asVoid,
      ),
    { discard: true },
  )
