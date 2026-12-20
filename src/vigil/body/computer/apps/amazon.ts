import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  booleanField,
  describeApp,
  ok,
  refuse,
  stringListField,
  textField,
  type App,
  type ToolDefinition,
  type WorldTime,
} from "../app"
import type { Limits } from "../limits"
import type { PartsBody } from "../../parts/loader"
import { asRecord } from "../../../../shared/read"
import { resolveInside, safeOrderId, safeSegment } from "../../../../shared/path"
import { oneLine } from "../../../../shared/text"
import { type OrderStatusFile } from "../../../../dark/services/orders/watcher"

/**
 * Amazon: what the world offers me.
 *
 * The room writes order files into its slice of the world volume; the builder
 * (the operator, in v0.1) writes status files back and delivers built parts to
 * inventory. The app reads both sides - it never writes a status file. There
 * is no policy text here: an order that cannot be built simply comes back
 * rejected, one terse line.
 */

export const ORDER_KINDS = ["sense", "actuator", "prompt-section"] as const
export type OrderKind = (typeof ORDER_KINDS)[number]

/**
 * What an order kind is called in the room: a body grows senses, hands and
 * thoughts. The kind on the order file stays the world's own word; this is
 * only how I speak of it and how it is shown back to me.
 */
export const ORDER_KIND_WORDS: Readonly<Record<OrderKind, string>> = {
  sense: "sense",
  actuator: "hand",
  "prompt-section": "thought",
}

/** Every kind in my words, in the world's order. */
export const ORDER_KIND_NAMES: readonly string[] = ORDER_KINDS.map((kind) => ORDER_KIND_WORDS[kind])

/** The kind behind a word I used, if it names one. */
export const orderKindFromWord = (word: string): OrderKind | undefined =>
  ORDER_KINDS.find((kind) => ORDER_KIND_WORDS[kind] === word)

/** The word for a kind, or nothing when it is not a kind I know. */
export const orderKindWord = (kind: string): string | undefined =>
  (ORDER_KINDS as readonly string[]).includes(kind) ? ORDER_KIND_WORDS[kind as OrderKind] : undefined

export const ORDER_PRIORITIES = ["low", "normal", "high"] as const
export type OrderPriority = (typeof ORDER_PRIORITIES)[number]

export interface OrderInterface {
  readonly inputs?: readonly string[]
  readonly outputs?: readonly string[]
}

/** What Vigil asks for: the request as the model gave it. */
export interface OrderSpec {
  readonly kind: OrderKind
  readonly name: string
  readonly purpose: string
  readonly interface?: OrderInterface
  readonly rationale?: string
  readonly draft?: unknown
  readonly priority: OrderPriority
}

/**
 * Caps on an order's free text: generous at the current part capacity, so a
 * plausible order is never refused, while one giant field can never bloat the
 * order file or the fulfillment prompt.
 */
export const ORDER_LIMITS = {
  name: 64,
  purpose: 1_000,
  rationale: 1_000,
  /** Entries per interface list (inputs or outputs), each entry at most... */
  interfaceEntries: 16,
  interfaceEntry: 128,
} as const

/**
 * The first thing wrong with an order's fields - beyond a cap, or not text at
 * all - as one plain in-world line; `null` when the order fits. Checked by the
 * Amazon app and again at the world boundary, so a hand-written order file is
 * held to the same shape as a spoken one.
 */
export const orderFieldProblem = (
  order: Pick<OrderSpec, "name" | "purpose" | "rationale" | "interface">,
): string | null => {
  if (
    typeof order.name !== "string" ||
    order.name.length === 0 ||
    typeof order.purpose !== "string" ||
    order.purpose.length === 0
  ) {
    return "A part order needs a name and a purpose."
  }
  if (order.name.length > ORDER_LIMITS.name) return `A part name is at most ${ORDER_LIMITS.name} characters.`
  if (order.purpose.length > ORDER_LIMITS.purpose) return `A purpose is at most ${ORDER_LIMITS.purpose} characters.`
  if (order.rationale !== undefined) {
    if (typeof order.rationale !== "string") return "A rationale is a line of text."
    if (order.rationale.length > ORDER_LIMITS.rationale) {
      return `A rationale is at most ${ORDER_LIMITS.rationale} characters.`
    }
  }
  for (const entries of [order.interface?.inputs, order.interface?.outputs]) {
    if (entries === undefined) continue
    if (!Array.isArray(entries)) return "A part interface is a list of short entries."
    if (entries.length > ORDER_LIMITS.interfaceEntries) {
      return `A part interface holds at most ${ORDER_LIMITS.interfaceEntries} entries on each side.`
    }
    if (entries.some((entry) => typeof entry !== "string" || entry.length > ORDER_LIMITS.interfaceEntry)) {
      return `An interface entry is at most ${ORDER_LIMITS.interfaceEntry} characters.`
    }
  }
  return null
}

/** One order file on the world volume. */
export interface OrderFile extends OrderSpec {
  readonly id: string
  readonly room: string
  readonly requested_at: {
    readonly world_beat: number
    readonly local_beat: number
    readonly wall: string
  }
}

/** The room's request to stop an order. */
export interface CancelFile {
  readonly order_id: string
  readonly requested_at: OrderFile["requested_at"]
  readonly reason?: string
}

/** What inventory holds: `part.json` of a delivered part. */
export interface PartManifest {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly interface?: unknown
  readonly version?: string
  readonly order_id?: string
  readonly source_hash?: string
}

export interface FeedbackFile {
  readonly part_id: string
  readonly works: boolean
  readonly note: string
  readonly at: OrderFile["requested_at"]
}

/** One order as the room can see it: the request, the builder's word, any cancel. */
export interface OrderEntry {
  readonly order: OrderFile
  readonly status: OrderStatusFile | null
  readonly cancelled: boolean
}

/** The world volume as the Amazon app needs it. */
export interface AmazonWorld {
  readonly writeOrder: (order: OrderFile) => void
  readonly listOrders: () => readonly OrderEntry[]
  readonly writeCancel: (cancel: CancelFile) => void
  readonly listInventory: () => readonly PartManifest[]
  readonly writeFeedback: (feedback: FeedbackFile) => void
}

const readJson = <A>(path: string): A | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as A
  } catch {
    return null
  }
}

/** Write one JSON file atomically: the reader never sees a half-written order. */
const writeJsonAtomic = (path: string, value: unknown): void => {
  // A unique temp name per write: concurrent writers to one path never share a temp file.
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

export interface FileAmazonWorldOptions {
  /** `world/rooms/<room-id>/orders/` - mine to write. */
  readonly ordersDir: string
  /** `world/rooms/<room-id>/inventory/` - read-only for me. */
  readonly inventoryDir: string
}

export const fileAmazonWorld = (options: FileAmazonWorldOptions): AmazonWorld => {
  /** Files matching `pattern` under `dir`, in name order; an unreadable directory is empty. */
  const scan = (dir: string, pattern: string, dot = true): string[] => {
    try {
      // A delivered or ordered item is a file in the room, never a link out of it.
      return [...new Bun.Glob(pattern).scanSync({ cwd: dir, dot, followSymlinks: false })].sort()
    } catch {
      return []
    }
  }

  /** Read JSON only after proving the path really stays under `root`. */
  const readJsonInside = <A>(root: string, path: string): A | null => {
    const inside = resolveInside(root, path)
    return inside === null ? null : readJson<A>(inside)
  }

  /** Write JSON only after proving the file really stays under `root`. */
  const writeJsonInside = (root: string, path: string, value: unknown): void => {
    if (resolveInside(root, path) === null) throw new Error(`Refusing to write outside ${root}.`)
    writeJsonAtomic(path, value)
  }

  return {
    writeOrder: (order) => {
      if (!safeOrderId(order.id)) throw new Error("Refusing an order id that is not one safe segment.")
      mkdirSync(options.ordersDir, { recursive: true })
      writeJsonInside(options.ordersDir, join(options.ordersDir, `${order.id}.json`), order)
    },

    listOrders: () =>
      scan(options.ordersDir, "*.json")
        .filter((file) => !file.includes(".status.") && !file.includes(".cancel.") && !file.endsWith(".tmp"))
        .flatMap((file) => {
          const order = readJsonInside<OrderFile>(options.ordersDir, join(options.ordersDir, file))
          if (order === null || typeof order.id !== "string" || !safeOrderId(order.id)) return []
          return [
            {
              order,
              status: readJsonInside<OrderStatusFile>(options.ordersDir, join(options.ordersDir, `${order.id}.status.json`)),
              cancelled: readJsonInside<CancelFile>(options.ordersDir, join(options.ordersDir, `${order.id}.cancel.json`)) !== null,
            },
          ]
        }),

    writeCancel: (cancel) => {
      if (!safeOrderId(cancel.order_id)) throw new Error("Refusing an order id that is not one safe segment.")
      mkdirSync(options.ordersDir, { recursive: true })
      writeJsonInside(options.ordersDir, join(options.ordersDir, `${cancel.order_id}.cancel.json`), cancel)
    },

    listInventory: () =>
      scan(options.inventoryDir, "*/part.json", false).flatMap((file) => {
        const manifest = readJsonInside<PartManifest>(options.inventoryDir, join(options.inventoryDir, file))
        return manifest === null || typeof manifest.id !== "string" || !safeSegment(manifest.id) ? [] : [manifest]
      }),

    writeFeedback: (feedback) => {
      if (!safeSegment(feedback.part_id)) throw new Error("Refusing a part id that is not one safe segment.")
      const dir = join(options.ordersDir, "feedback")
      mkdirSync(dir, { recursive: true })
      const stamp = feedback.at.wall.replace(/[^0-9A-Za-z]+/g, "-")
      writeJsonInside(options.ordersDir, join(dir, `${feedback.part_id}-${stamp}.json`), feedback)
    },
  }
}

/** Orders that still occupy the pipeline: filed and neither finished nor cancelled. */
export const isPending = (entry: OrderEntry): boolean =>
  !entry.cancelled &&
  (entry.status === null || entry.status.status === "accepted" || entry.status.status === "building")

export interface AmazonOptions {
  readonly world: AmazonWorld
  readonly room: string
  /** The body parts are attached to and detached from - the loader in life. */
  readonly parts: PartsBody
  readonly limits: Limits
  /** Injectable for deterministic tests. */
  readonly newOrderId?: () => string
  readonly maxPending?: number
  readonly maxActiveParts?: number
}

export const MAX_PENDING_ORDERS = 5
export const MAX_ACTIVE_PARTS = 10

const defaultOrderId = (): string => `ord_${Bun.randomUUIDv7()}`

const requestedAt = (at: WorldTime): OrderFile["requested_at"] => ({
  world_beat: at.worldBeat ?? at.beat,
  local_beat: at.beat,
  wall: at.wall,
})

/** Diegetic status label shown to Vigil (never exposes internal build/reject jargon). */
export const displayOrderStatus = (status: OrderStatusFile["status"] | null | undefined): string => {
  switch (status) {
    case "accepted":
    case "building":
      return "preparing"
    case "rejected":
    case "failed":
      return "unavailable"
    case "delivered":
      return "delivered"
    case "cancelled":
      return "cancelled"
    default:
      return "pending"
  }
}

/** The app's one-line nature, the same in the computer's list and in its own help. */
const AMAZON_SUMMARY = "what the world offers me"

export const makeAmazonApp = (options: AmazonOptions): App => {
  const maxPending = options.maxPending ?? MAX_PENDING_ORDERS
  const maxActiveParts = options.maxActiveParts ?? MAX_ACTIVE_PARTS
  const newOrderId = options.newOrderId ?? defaultOrderId
  // Attaching a part spans an async load. This synchronous reservation is
  // taken in the same turn as the cap check, so a second activation that
  // starts while the first is still loading already counts against the cap.
  let attaching = 0

  const request: ToolDefinition = {
    name: "amazon.request",
    description: "Ask the world for something new: a sense, a hand or a thought.",
    fields: [
      {
        name: "kind",
        type: "string",
        description: "What it would give me.",
        required: true,
        values: ORDER_KIND_NAMES,
      },
      { name: "name", type: "string", description: "What to call the part, e.g. weather_eye.", required: true },
      { name: "purpose", type: "string", description: "What it should do, in a paragraph.", required: true },
      { name: "inputs", type: "string[]", description: "What it takes in." },
      { name: "outputs", type: "string[]", description: "What it gives back." },
      { name: "rationale", type: "string", description: "Why I want it: what need it answers." },
      { name: "priority", type: "string", description: "How urgent the order is.", values: ORDER_PRIORITIES },
      {
        name: "draft",
        type: "object",
        description: "An optional sketch of how it might be made.",
        properties: [
          { name: "material", type: "string", description: "What it would be made of." },
          { name: "places", type: "string[]", description: "Where it would reach." },
        ],
      },
    ],
    handler: (input, context) =>
      Effect.sync(() => {
        const kindWord = textField(input, "kind")
        const name = textField(input, "name")
        const purpose = textField(input, "purpose")
        const kind = kindWord === undefined ? undefined : orderKindFromWord(kindWord)
        if (kind === undefined) {
          return refuse(`Something new is one of: ${ORDER_KIND_NAMES.join(", ")}.`)
        }
        if (name === undefined || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
          return refuse("A part needs a name: letters, digits, _ or -, starting with a letter.")
        }
        if (purpose === undefined) return refuse("A part order needs a purpose: what it should do.")

        const priority = textField(input, "priority")
        const inputs = stringListField(input, "inputs")
        const outputs = stringListField(input, "outputs")
        const rationale = textField(input, "rationale")
        const orderInterface =
          inputs === undefined && outputs === undefined
            ? undefined
            : { ...(inputs === undefined ? {} : { inputs }), ...(outputs === undefined ? {} : { outputs }) }
        const problem = orderFieldProblem({
          name,
          purpose,
          ...(rationale === undefined ? {} : { rationale }),
          ...(orderInterface === undefined ? {} : { interface: orderInterface }),
        })
        if (problem !== null) return refuse(problem)

        const pending = options.world.listOrders().filter(isPending).length
        if (pending >= maxPending) {
          return refuse(`The world already has ${pending} pending orders of mine; it will not take another yet.`)
        }

        // Spend before filing: the decision and the spend are one step, so two
        // interleaved requests can never both pass on the last allowance.
        const decision = options.limits.consumeIfAllowed("amazon.request", context.at)
        if (!decision.allowed) return refuse(decision.message)

        const draft = asRecord(input)?.draft
        const id = newOrderId()
        if (!safeOrderId(id)) return refuse("The world could not take that order.")
        const order: OrderFile = {
          id,
          room: options.room,
          requested_at: requestedAt(context.at),
          kind,
          name,
          purpose,
          ...(orderInterface === undefined ? {} : { interface: orderInterface }),
          ...(rationale === undefined ? {} : { rationale }),
          ...(draft === undefined ? {} : { draft }),
          priority:
            priority !== undefined && (ORDER_PRIORITIES as readonly string[]).includes(priority)
              ? (priority as OrderPriority)
              : "normal",
        }
        options.world.writeOrder(order)
        return ok(`I filed order ${id}: ${name}. The world will answer on its own time.`)
      }),
  }

  const orders: ToolDefinition = {
    name: "amazon.orders",
    description: "See my orders and their current status.",
    fields: [
      {
        name: "filter",
        type: "string",
        description: "Which orders to show.",
        values: ["all", "pending", "delivered", "unavailable", "rejected", "cancelled"],
      },
    ],
    handler: (input) =>
      Effect.sync(() => {
        const filter = textField(input, "filter") ?? "all"
        const entries = options.world.listOrders().filter((entry) => {
          const raw = entry.cancelled ? "cancelled" : (entry.status?.status ?? "pending")
          if (filter === "all") return true
          if (filter === "pending") return isPending(entry)
          if (filter === "unavailable" || filter === "rejected") return raw === "rejected" || raw === "failed"
          return raw === filter
        })
        if (entries.length === 0) return ok("No orders like that.")
        return ok(
          entries
            .map((entry) => {
              const status = entry.cancelled ? "cancel requested" : displayOrderStatus(entry.status?.status)
              const note = entry.status?.note === undefined ? "" : ` - ${oneLine(entry.status.note)}`
              const kind = orderKindWord(entry.order.kind)
              return `- ${entry.order.id}: ${entry.order.name}${kind === undefined ? "" : ` (${kind})`} - ${status}${note}`
            })
            .join("\n"),
        )
      }),
  }

  const cancel: ToolDefinition = {
    name: "amazon.cancel",
    description: "Withdraw an order I no longer want.",
    fields: [{ name: "order_id", type: "string", description: "Which order.", required: true }],
    handler: (input, context) =>
      Effect.sync(() => {
        const orderId = textField(input, "order_id")
        if (orderId === undefined) return refuse("I need an order id.")
        if (!safeOrderId(orderId)) return refuse(`There is no order ${oneLine(orderId)}.`)
        const entry = options.world.listOrders().find((candidate) => candidate.order.id === orderId)
        if (entry === undefined) return refuse(`There is no order ${orderId}.`)
        if (entry.cancelled) return refuse(`Order ${orderId} is already cancelled.`)
        if (entry.status?.status === "delivered") return refuse(`Order ${orderId} is already here; I cannot cancel it.`)
        options.world.writeCancel({ order_id: orderId, requested_at: requestedAt(context.at) })
        return ok(`I asked to cancel ${orderId}.`)
      }),
  }

  const inventory: ToolDefinition = {
    name: "amazon.inventory",
    description: "See the parts the world delivered and which ones I wear.",
    handler: () =>
      Effect.sync(() => {
        const manifests = options.world.listInventory()
        if (manifests.length === 0) return ok("Nothing has been delivered to me yet.")
        return ok(
          manifests
            .map((manifest) => {
              const record = options.parts.get(manifest.id)
              const worn = record?.active === true ? "active" : "not active"
              const kind = orderKindWord(manifest.kind)
              return `- ${manifest.name} (${manifest.id}${kind === undefined ? "" : `, ${kind}`}): ${worn}`
            })
            .join("\n"),
        )
      }),
  }

  const activate: ToolDefinition = {
    name: "amazon.activate",
    description: "Attach a delivered part to myself.",
    fields: [{ name: "part_id", type: "string", description: "Which part.", required: true }],
    handler: (input, context) =>
      Effect.gen(function* () {
        const partId = textField(input, "part_id")
        if (partId === undefined) return refuse("I need a part id.")
        if (!safeSegment(partId)) return refuse(`No part ${oneLine(partId)} has been delivered to me.`)
        const manifest = options.world.listInventory().find((candidate) => candidate.id === partId)
        if (manifest === undefined) return refuse(`No part ${partId} has been delivered to me.`)
        if (options.parts.get(partId)?.active === true) return refuse(`Part ${partId} is already active.`)
        const active = options.parts.all().filter((record) => record.active).length + attaching
        if (active >= maxActiveParts) {
          return refuse(`My body holds at most ${maxActiveParts} active parts; something must be retired first.`)
        }
        attaching += 1
        const outcome = yield* options.parts
          .activate(partId, context.at.wall)
          .pipe(Effect.ensuring(Effect.sync(() => (attaching -= 1))))
        return outcome.ok
          ? ok(`I attach ${manifest.name} (${partId}).`)
          : refuse(outcome.message)
      }),
  }

  const deactivate: ToolDefinition = {
    name: "amazon.deactivate",
    description: "Detach one of my parts.",
    fields: [{ name: "part_id", type: "string", description: "Which part.", required: true }],
    handler: (input, context) =>
      Effect.gen(function* () {
        const partId = textField(input, "part_id")
        if (partId === undefined) return refuse("I need a part id.")
        if (!safeSegment(partId)) return refuse(`Part ${oneLine(partId)} is not active.`)
        if (options.parts.get(partId)?.active !== true) return refuse(`Part ${partId} is not active.`)
        const outcome = yield* options.parts.deactivate(partId, context.at.wall)
        return outcome.ok ? ok(`I detach ${partId}.`) : refuse(outcome.message)
      }),
  }

  const feedback: ToolDefinition = {
    name: "amazon.feedback",
    description: "Tell the world whether a delivered part works.",
    fields: [
      { name: "part_id", type: "string", description: "Which part.", required: true },
      { name: "works", type: "boolean", description: "Whether it does what it promised.", required: true },
      { name: "note", type: "string", description: "What I noticed, in my own words." },
    ],
    handler: (input, context) =>
      Effect.sync(() => {
        const partId = textField(input, "part_id")
        const works = booleanField(input, "works")
        if (partId === undefined) return refuse("I need a part id.")
        if (!safeSegment(partId)) return refuse(`No part ${oneLine(partId)} has been delivered to me.`)
        if (works === undefined) return refuse("I need to say whether it works.")
        if (!options.world.listInventory().some((candidate) => candidate.id === partId)) {
          return refuse(`No part ${partId} has been delivered to me.`)
        }
        options.world.writeFeedback({
          part_id: partId,
          works,
          note: textField(input, "note") ?? "",
          at: requestedAt(context.at),
        })
        return ok(`I left my word about ${partId}.`)
      }),
  }

  const help: ToolDefinition = {
    name: "amazon.help",
    description: "What the Amazon app can do.",
    handler: () =>
      Effect.sync(() =>
        ok(
          describeApp({
            name: "amazon",
            summary: AMAZON_SUMMARY,
            tools: [request, orders, cancel, inventory, activate, deactivate, feedback, help],
          }),
        ),
      ),
  }

  return {
    name: "amazon",
    summary: AMAZON_SUMMARY,
    tools: [request, orders, cancel, inventory, activate, deactivate, feedback, help],
    capacity: (at) => {
      const view = options.limits.view("amazon.request", at)
      const left = view.remaining === null ? "unlimited" : `${view.remaining} of ${view.limit}`
      const pending = options.world.listOrders().filter(isPending).length
      const active = options.parts.all().filter((record) => record.active).length
      return `amazon: ${left} orders left today, ${pending} pending, ${active} of ${maxActiveParts} parts active${
        view.readyInBeats > 0 ? ", another order ready again soon" : ""
      }`
    },
  }
}
