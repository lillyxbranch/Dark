import { Effect, Stream, type Scope } from "effect"
import type { BusMessage } from "../../../dark/services/chat/bus"
import type { OrderStatusChange } from "../../../dark/services/orders/watcher"
import type { ComputerAvailability } from "../../body/computer/computer"
import type { Inbox } from "./inbox"
import type { InputJudgment, Subconscious } from "../subconscious"

/**
 * The sense side of the room's computer: what reaches me from outside.
 *
 * The clock is a sense too, but not an inbox one: time is intrinsic, carried
 * into every tick by the world port (world beat, local beat, age), so it is
 * never queued behind anything else.
 */

/**
 * What a sense is called: the two the room ships with, internal autonomic
 * sources, or the name of the part that brought a new one.
 */
export type SenseName = "chat" | "order-status" | "memory" | "reflection" | "self" | "operator" | (string & {})

/** One typed perception delivered to a tick, preserving which organ sensed it. */
export interface Perception {
  readonly source: SenseName
  readonly text: string
  readonly ts?: string
}

/** One thing one sense perceived, ready for the inbox. */
export interface PerceivedInput {
  readonly sense: SenseName
  readonly text: string
}

/** Human-facing organ label for a sense source; `operator` stays unlabeled. */
export const senseLabel = (source: SenseName): string | null => {
  switch (source) {
    case "operator":
      return null
    case "chat":
      return "Chat"
    case "order-status":
      return "Order updates"
    case "memory":
      return "Memory"
    case "reflection":
      return "Reflection"
    case "self":
      return "Self"
    default:
      return source
  }
}

/** Plain text of a perception (used for recall cues, attention, and Snap input). */
export const perceptionText = (entry: Perception): string => {
  const label = senseLabel(entry.source)
  return label === null ? entry.text : `${label}: ${entry.text}`
}

/** Render perceptions grouped cleanly by organ for `## In front of me`. */
export const renderPerceptions = (entries: readonly Perception[]): readonly string[] => {
  const groups = new Map<string, string[]>()
  const unlabelled: string[] = []
  for (const entry of entries) {
    const label = senseLabel(entry.source)
    if (label === null) {
      unlabelled.push(`- ${entry.text}`)
      continue
    }
    const bucket = groups.get(label)
    if (bucket === undefined) groups.set(label, [entry.text])
    else bucket.push(entry.text)
  }
  const lines: string[] = [...unlabelled]
  for (const [label, items] of groups) {
    lines.push(`${label}:`, ...items.map((text) => `- ${text}`))
  }
  return lines
}

/** A running sense: a stream of perceived inputs. */
export interface Sense {
  readonly name: SenseName
  readonly inputs: Stream.Stream<PerceivedInput>
}

export const chatInput = (message: BusMessage): PerceivedInput => ({
  sense: "chat",
  text: `${message.from}: ${message.text}`,
})

const diegeticStatus = (status: OrderStatusChange["status"]): string => {
  switch (status) {
    case "accepted":
    case "building":
      return "preparing"
    case "rejected":
    case "failed":
      return "unavailable"
    default:
      return status
  }
}

export const orderStatusInput = (change: OrderStatusChange): PerceivedInput => ({
  sense: "order-status",
  text: `order ${change.orderId}: ${diegeticStatus(change.status)}${change.note === undefined ? "" : ` - ${change.note}`}`,
})

/**
 * Chat from other Vigils. I hear it only through a working chat app: the
 * computer on and the app discovered - messages arriving before that are not
 * perceived at all. The messages are the same bus the chat app speaks on.
 */
export const chatSense = (
  messages: Stream.Stream<BusMessage>,
  computer: ComputerAvailability,
  selfName?: string,
  onReceive?: (message: BusMessage) => void,
): Sense => ({
  name: "chat",
  inputs: messages.pipe(
    Stream.filter((message) => selfName === undefined || message.from !== selfName),
    Stream.filterEffect(() => computer.appAvailable("chat")),
    Stream.tap((message) => (onReceive === undefined ? Effect.void : Effect.sync(() => onReceive(message)))),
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
const WAKE_ANYWAY: InputJudgment = { interrupt: true, novelty: 0, importance: 5, source: "heuristic" }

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
