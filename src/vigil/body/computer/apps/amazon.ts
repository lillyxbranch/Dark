import { Effect } from "effect"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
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
 * Amazon: ordering parts from the world.
 *
 * The room writes order files into its slice of the world volume; the builder
 * (the operator, in v0.1) writes status files back and delivers built parts to
 * inventory. The app reads both sides - it never writes a status file. There
 * is no policy text here: an order that cannot be built simply comes back
 * rejected, one terse line.
 */

export const ORDER_KINDS = ["sense", "actuator", "prompt-section"] as const
export type OrderKind = (typeof ORDER_KINDS)[number]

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
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temporary, path)
}

export interface FileAmazonWorldOptions {
  /** `world/rooms/<room-id>/orders/` - mine to write. */
  readonly ordersDir: string
  /** `world/rooms/<room-id>/inventory/` - read-only for me. */
  readonly inventoryDir: string
}

export const fileAmazonWorld = (options: FileAmazonWorldOptions): AmazonWorld => {
  /** Files matching `pattern` under `dir`, in name order; an unreadable directory is empty. */
  const scan = (dir: string, pattern: string): string[] => {
    try {
      // A delivered or ordered item is a file in the room, never a link out of it.
      return [...new Bun.Glob(pattern).scanSync({ cwd: dir, dot: true, followSymlinks: false })].sort()
    } catch {
      return []
    }
  }

  /** Read JSON only after proving the path really stays under `root`. */
  const readJsonInside = <A>(root: string, path: string): A | null => {
    const inside = resolveInside(root, path)
    return inside === null ? null : readJson<A>(inside)
  }

  /** Write JSON only after proving both the file and its temporary stay under `root`. */
  const writeJsonInside = (root: string, path: string, value: unknown): void => {
    if (resolveInside(root, path) === null || resolveInside(root, `${path}.tmp`) === null) {
      throw new Error(`Refusing to write outside ${root}.`)
    }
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
      scan(options.inventoryDir, "*/part.json").flatMap((file) => {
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

export const makeAmazonApp = (options: AmazonOptions): App => {
  const maxPending = options.maxPending ?? MAX_PENDING_ORDERS
  const maxActiveParts = options.maxActiveParts ?? MAX_ACTIVE_PARTS
  const newOrderId = options.newOrderId ?? defaultOrderId

  const request: ToolDefinition = {
    name: "amazon.request",
    description: "Order a part from the world: a new sense, actuator or prompt section.",
    fields: [
      {
        name: "kind",
        type: "string",
        description: "What the part changes.",
        required: true,
        values: ORDER_KINDS,
      },
      { name: "name", type: "string", description: "What to call the part, e.g. weather_eye.", required: true },
      { name: "purpose", type: "string", description: "What it should do, in a paragraph.", required: true },
      { name: "inputs", type: "string[]", description: "What it takes in." },
      { name: "outputs", type: "string[]", description: "What it gives back." },
      { name: "rationale", type: "string", description: "Why this part, which drive or goal it serves." },
      { name: "priority", type: "string", description: "How urgent the order is.", values: ORDER_PRIORITIES },
      {
        name: "draft",
        type: "object",
        description: "An optional draft of how it might be built.",
        properties: [
          { name: "language", type: "string", description: "What it would be written in." },
          { name: "files", type: "string[]", description: "The files the draft would touch." },
        ],
      },
    ],
    handler: (input, context) =>
      Effect.sync(() => {
        const kind = textField(input, "kind")
        const name = textField(input, "name")
        const purpose = textField(input, "purpose")
        if (kind === undefined || !(ORDER_KINDS as readonly string[]).includes(kind)) {
          return refuse(`A part is one of: ${ORDER_KINDS.join(", ")}.`)
        }
        if (name === undefined || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
          return refuse("A part needs a name: letters, digits, _ or -, starting with a letter.")
        }
        if (purpose === undefined) return refuse("A part order needs a purpose: what it should do.")

        const decision = options.limits.check("amazon.request", context.at)
        if (!decision.allowed) return refuse(decision.message)

        const pending = options.world.listOrders().filter(isPending).length
        if (pending >= maxPending) {
          return refuse(`The world already has ${pending} pending orders of mine; it will not take another yet.`)
        }

        const priority = textField(input, "priority")
        const inputs = stringListField(input, "inputs")
        const outputs = stringListField(input, "outputs")
        const rationale = textField(input, "rationale")
        const draft = asRecord(input)?.draft
        const id = newOrderId()
        if (!safeOrderId(id)) return refuse("The world could not take that order.")
        const order: OrderFile = {
          id,
          room: options.room,
          requested_at: requestedAt(context.at),
          kind: kind as OrderKind,
          name,
          purpose,
          ...(inputs === undefined && outputs === undefined
            ? {}
            : { interface: { ...(inputs === undefined ? {} : { inputs }), ...(outputs === undefined ? {} : { outputs }) } }),
          ...(rationale === undefined ? {} : { rationale }),
          ...(draft === undefined ? {} : { draft }),
          priority:
            priority !== undefined && (ORDER_PRIORITIES as readonly string[]).includes(priority)
              ? (priority as OrderPriority)
              : "normal",
        }
        options.world.writeOrder(order)
        options.limits.consume("amazon.request", context.at)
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
              return `- ${entry.order.id}: ${entry.order.name} (${entry.order.kind}) - ${status}${note}`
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
              return `- ${manifest.name} (${manifest.id}, ${manifest.kind}): ${worn}`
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
        const active = options.parts.all().filter((record) => record.active).length
        if (active >= maxActiveParts) {
          return refuse(`My body holds at most ${maxActiveParts} active parts; something must be retired first.`)
        }
        const outcome = yield* options.parts.activate(partId, context.at.wall)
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
            summary: "the one way I grow",
            tools: [request, orders, cancel, inventory, activate, deactivate, feedback, help],
          }),
        ),
      ),
  }

  return {
    name: "amazon",
    summary: "ordering parts from the world",
    tools: [request, orders, cancel, inventory, activate, deactivate, feedback, help],
    capacity: (at) => {
      const view = options.limits.view("amazon.request", at)
      const left = view.remaining === null ? "unlimited" : `${view.remaining} of ${view.limit}`
      const pending = options.world.listOrders().filter(isPending).length
      const active = options.parts.all().filter((record) => record.active).length
      return `amazon: ${left} orders left today, ${pending} pending, ${active} of ${maxActiveParts} parts active${
        view.readyInBeats > 0 ? `, order ready in ${view.readyInBeats} beats` : ""
      }`
    },
  }
}
