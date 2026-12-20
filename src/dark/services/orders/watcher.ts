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

/**
 * Statuses an order never leaves. Once the builder has written one of these,
 * later files - a cancel request arriving after delivery, say - cannot move
 * it: the order is settled.
 */
export const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatusName> = new Set([
  "delivered",
  "rejected",
  "failed",
  "cancelled",
])

export const isTerminalOrderStatus = (status: OrderStatusName): boolean =>
  TERMINAL_ORDER_STATUSES.has(status)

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
 * wants to be told. Bounded: when the sense falls behind, the newest changes
 * are dropped rather than blocking the watcher's scan of the order directory.
 * The status files remain the durable record of what happened.
 */
export interface OrderStatusFeed {
  readonly changes: Stream.Stream<OrderStatusChange>
  readonly publish: (change: OrderStatusChange) => Effect.Effect<void>
}

export const makeOrderStatusFeed = (
  capacity: number = ORDER_FEED_CAPACITY,
): Effect.Effect<OrderStatusFeed> =>
  Effect.gen(function* () {
    // Dropping, not backpressuring: a blocked sense must never stop the
    // watcher from reading the directory and keeping its durable state true.
    const changes = yield* Queue.dropping<OrderStatusChange>(capacity)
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
  // A settled order outranks a cancel request: once delivered, a `.cancel.json`
  // that arrives late only asks for something already impossible.
  if (entry.cancelled && (entry.status === null || !isTerminalOrderStatus(entry.status.status))) {
    return { status: "cancelled" }
  }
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
 *
 * The returned state holds only orders still in play: a settled order is
 * announced once, when it settles, and then pruned - its status file is the
 * durable record, so the stored state stays bounded by the open orders.
 */
export const orderStatusChanges = (
  seen: ReadonlyMap<string, OrderStatusName>,
  entries: readonly WatchedOrder[],
): OrderStatusDiff => {
  const next = new Map<string, OrderStatusName>()
  const changes: OrderStatusChange[] = []
  for (const entry of entries) {
    const current = orderStatusOf(entry)
    if (current === null) continue
    const before = seen.get(entry.order.id)
    // First sight of a settled order is history, not news: never replay it.
    if (before === undefined && isTerminalOrderStatus(current.status)) continue
    const settled = isTerminalOrderStatus(current.status)
    if (before !== current.status) {
      changes.push({
        orderId: entry.order.id,
        status: current.status,
        ...(current.note === undefined ? {} : { note: current.note }),
      })
    }
    if (!settled) next.set(entry.order.id, current.status)
  }
  return { changes, seen: next }
}

/** What the watcher can see: the room's orders as the Amazon app lists them. */
export interface OrderStatusSource {
  readonly listOrders: () => readonly WatchedOrder[]
}

/**
 * The one-blob key order state was kept under before it became one row per
 * order. Read once on boot and migrated, never written again.
 */
export const ORDERS_NOTIFIED_STATE_KEY = "orders.notified"

/** One harness-state row per order still in play, keyed under this prefix. */
export const ORDERS_NOTIFIED_PREFIX = "orders.notified."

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
  /**
   * Optional durable store for the last announced status of each order, kept
   * one row per open order so it never grows with the orders of the past.
   */
  readonly store?: {
    readonly readState: (key: string) => string | null
    readonly writeState: (key: string, value: string) => void
    readonly readStates: (prefix: string) => readonly { readonly key: string; readonly value: string }[]
    readonly deleteState: (key: string) => void
  }
}

const asOrderStatus = (value: string): OrderStatusName | undefined =>
  (ORDER_STATUSES as readonly string[]).includes(value) ? (value as OrderStatusName) : undefined

const orderStateKey = (orderId: string): string => `${ORDERS_NOTIFIED_PREFIX}${orderId}`

const loadSeen = (store?: OrderStatusWatchOptions["store"]): Map<string, OrderStatusName> => {
  if (store === undefined) return new Map()
  const seen = new Map<string, OrderStatusName>()
  for (const row of store.readStates(ORDERS_NOTIFIED_PREFIX)) {
    const status = asOrderStatus(row.value)
    const orderId = row.key.slice(ORDERS_NOTIFIED_PREFIX.length)
    if (status === undefined || orderId.length === 0 || isTerminalOrderStatus(status)) continue
    seen.set(orderId, status)
  }
  // The one-blob state from before per-order rows: read it once, then forget
  // it. Settled orders are dropped - their status files remember them.
  const legacy = readJsonState(store, ORDERS_NOTIFIED_STATE_KEY)
  if (legacy !== null) {
    for (const [orderId, value] of Object.entries(legacy)) {
      const status = typeof value === "string" ? asOrderStatus(value) : undefined
      if (status === undefined || isTerminalOrderStatus(status) || seen.has(orderId)) continue
      seen.set(orderId, status)
      store.writeState(orderStateKey(orderId), status)
    }
    store.deleteState(ORDERS_NOTIFIED_STATE_KEY)
  }
  return seen
}

/** Keep exactly the rows for the orders still in play; prune the rest. */
const saveSeen = (
  store: OrderStatusWatchOptions["store"],
  before: ReadonlyMap<string, OrderStatusName>,
  after: ReadonlyMap<string, OrderStatusName>,
): void => {
  if (store === undefined) return
  for (const [orderId, status] of after) {
    if (before.get(orderId) !== status) store.writeState(orderStateKey(orderId), status)
  }
  for (const orderId of before.keys()) {
    if (!after.has(orderId)) store.deleteState(orderStateKey(orderId))
  }
}

/**
 * Watch order files and publish every status change. Uses `fs.watch` signaling
 * a race-free `Queue.dropping(1)` when a directory is provided (falling back
 * to periodic scans) and never advances `seen` while `canDeliver` is false, so
 * notifications turned on later receive every update that arrived while off.
 * A settled order is announced once and then pruned from `seen` and the store.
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
          const before = seen
          const diff = orderStatusChanges(seen, options.source.listOrders())
          seen = new Map(diff.seen)
          saveSeen(options.store, before, seen)
          for (const change of diff.changes) yield* options.feed.publish(change)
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
