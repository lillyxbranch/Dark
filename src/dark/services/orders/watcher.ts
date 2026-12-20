import { Effect, Queue, Stream } from "effect"
import { existsSync, watch, type FSWatcher } from "node:fs"
import { readJsonState } from "../../../shared/read"

/**
 * Every status an order can carry, as the builder writes them.
 *
 * This is the one declaration: the Amazon app's order files and the
 * order-status sense both speak this vocabulary, under these names.
 */
export const ORDER_STATUSES = [
  "accepted",
  "rejected",
  "building",
  "delivered",
  "failed",
  "cancelled",
] as const

export type OrderStatusName = (typeof ORDER_STATUSES)[number]

/** The builder's answer to one order, as written in `<order-id>.status.json`. */
export interface OrderStatusFile {
  readonly status: OrderStatusName
  readonly by?: string
  readonly at?: string
  readonly note?: string
  readonly part_id?: string
  readonly history?: readonly unknown[]
}

/** One change in one order's life, as the Amazon app learns it. */
export interface OrderStatusChange {
  readonly orderId: string
  readonly status: OrderStatusName
  readonly note?: string
}

/** How many status changes may wait for the order-status sense. */
export const ORDER_FEED_CAPACITY = 64

/**
 * The Amazon app's notification source: the builder writes status files, the
 * app publishes them here, and the order-status sense decides whether Vigil
 * wants to be told. Bounded and lossless, like every input.
 */
export interface OrderStatusFeed {
  readonly changes: Stream.Stream<OrderStatusChange>
  readonly publish: (change: OrderStatusChange) => Effect.Effect<void>
}

export const makeOrderStatusFeed = (
  capacity: number = ORDER_FEED_CAPACITY,
): Effect.Effect<OrderStatusFeed> =>
  Effect.gen(function* () {
    const changes = yield* Queue.bounded<OrderStatusChange>(capacity)
    return {
      changes: Stream.fromQueue(changes),
      publish: (change) => Queue.offer(changes, change).pipe(Effect.asVoid),
    }
  })

/** One order as the watcher reads it: the app file's shape, structurally. */
export interface WatchedOrder {
  readonly order: { readonly id: string }
  readonly status: OrderStatusFile | null
  readonly cancelled: boolean
}

/** What an order says right now: its status file, or a cancel, or nothing yet. */
export const orderStatusOf = (entry: WatchedOrder): { readonly status: OrderStatusName; readonly note?: string } | null => {
  if (entry.cancelled) return { status: "cancelled" }
  if (entry.status === null) return null
  return entry.status.note === undefined
    ? { status: entry.status.status }
    : { status: entry.status.status, note: entry.status.note }
}

export interface OrderStatusDiff {
  readonly changes: readonly OrderStatusChange[]
  readonly seen: ReadonlyMap<string, OrderStatusName>
}

/**
 * What changed since last time: one change per order whose status moved.
 * An order with no status yet is not a change - there is nothing to say.
 */
export const orderStatusChanges = (
  seen: ReadonlyMap<string, OrderStatusName>,
  entries: readonly WatchedOrder[],
): OrderStatusDiff => {
  const next = new Map(seen)
  const changes: OrderStatusChange[] = []
  for (const entry of entries) {
    const current = orderStatusOf(entry)
    if (current === null) continue
    const before = next.get(entry.order.id)
    if (before === current.status) continue
    next.set(entry.order.id, current.status)
    changes.push({
      orderId: entry.order.id,
      status: current.status,
      ...(current.note === undefined ? {} : { note: current.note }),
    })
  }
  return { changes, seen: next }
}

/** What the watcher can see: the room's orders as the Amazon app lists them. */
export interface OrderStatusSource {
  readonly listOrders: () => readonly WatchedOrder[]
}

export const ORDERS_NOTIFIED_STATE_KEY = "orders.notified"

export interface OrderStatusWatchOptions {
  readonly source: OrderStatusSource
  readonly feed: OrderStatusFeed
  /** How often status files are scanned as a fallback; defaults to 5s. */
  readonly pollEvery?: number
  /** Optional directory to watch with `fs.watch` for instant status updates. */
  readonly watchDir?: string
  /**
   * Optional delivery gate (e.g. amazon open + notifications on). When false,
   * unseen status changes stay pending instead of being dropped, so enabling
   * notifications later immediately replays missed updates.
   */
  readonly canDeliver?: () => Effect.Effect<boolean>
  /** Optional durable store for `lastNotifiedStatus` across restarts. */
  readonly store?: {
    readonly readState: (key: string) => string | null
    readonly writeState: (key: string, value: string) => void
  }
}

const loadSeen = (store?: OrderStatusWatchOptions["store"]): Map<string, OrderStatusName> => {
  if (store === undefined) return new Map()
  const parsed = readJsonState(store, ORDERS_NOTIFIED_STATE_KEY)
  if (parsed === null) return new Map()
  const entries = Object.entries(parsed).filter(
    (entry): entry is [string, OrderStatusName] =>
      typeof entry[1] === "string" && (ORDER_STATUSES as readonly string[]).includes(entry[1]),
  )
  return new Map(entries)
}

const saveSeen = (store: OrderStatusWatchOptions["store"], seen: ReadonlyMap<string, OrderStatusName>): void => {
  store?.writeState(ORDERS_NOTIFIED_STATE_KEY, JSON.stringify(Object.fromEntries(seen.entries())))
}

/**
 * Watch order files and publish every status change. Uses `fs.watch` signaling
 * a race-free `Queue.dropping(1)` when a directory is provided (falling back
 * to periodic scans) and never advances `seen` while `canDeliver` is false, so
 * notifications turned on later receive every update that arrived while off.
 */
export const watchOrderStatus = (
  options: OrderStatusWatchOptions,
): Effect.Effect<never> =>
  Effect.gen(function* () {
    let seen = loadSeen(options.store)
    const signal = yield* Queue.dropping<void>(1)

    let watcher: FSWatcher | undefined
    const ensureWatcher = () => {
      if (watcher !== undefined || options.watchDir === undefined || !existsSync(options.watchDir)) return
      try {
        watcher = watch(options.watchDir, () => {
          Queue.offerUnsafe(signal, undefined)
        })
      } catch {
        watcher = undefined
      }
    }

    yield* Effect.forever(
      Effect.gen(function* () {
        ensureWatcher()
        const deliverable = options.canDeliver === undefined ? true : yield* options.canDeliver()
        if (deliverable) {
          const diff = orderStatusChanges(seen, options.source.listOrders())
          if (diff.changes.length > 0) {
            seen = new Map(diff.seen)
            saveSeen(options.store, seen)
            for (const change of diff.changes) yield* options.feed.publish(change)
          }
        }
        yield* Effect.raceFirst(
          Effect.sleep(options.pollEvery ?? 5_000),
          Queue.take(signal),
        )
      }),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          watcher?.close()
          watcher = undefined
        }),
      ),
    )
    return yield* Effect.never
  })
