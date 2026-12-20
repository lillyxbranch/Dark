import { Deferred, Effect, Option } from "effect"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { writeJsonAtomic } from "../../../shared/json-file"
import { safeSegment } from "../../../shared/path"
import { orderFieldProblem, type OrderEntry, type OrderFile } from "../../../vigil/body/computer/apps/amazon"
import { sourceHash, type DeliveredManifest } from "../../../vigil/body/parts/loader"
import type { Decide } from "../../../vigil/mind/subconscious"
import type { ReasoningEffort } from "../../../vigil/mind/tick/ports"
import { isTerminalOrderStatus, type OrderStatusFile, type OrderStatusName } from "../orders/watcher"
import { judgeAdmissibility, vagueUnavailableNote } from "./admissibility"
import { buildPartPrompt, extractTypeScript } from "./prompt"
import { verifyGeneratedSource } from "./verify"

export const MAX_REPAIR_ATTEMPTS = 2
/** Hard per-attempt wall-clock ceiling for Savant code generation. */
export const GENERATE_TIMEOUT_MS = 90_000

export interface AmazonDeps {
  readonly ordersDir: string
  readonly inventoryDir: string
  /** The world volume; verification's sandbox masks it from generated parts. */
  readonly worldDir?: string
  /** The room's own data (its mind and logs); `--data` may put it outside the world. */
  readonly dataDir?: string
  readonly generate: (prompt: string, options?: { readonly effort?: ReasoningEffort }) => Effect.Effect<string, unknown>
  readonly decide?: Decide
  readonly now?: () => Date
  /** Per-attempt codegen timeout; defaults to `GENERATE_TIMEOUT_MS`. */
  readonly generateTimeoutMs?: number
  readonly onEvent?: (event: AmazonEvent) => void
}

export type AmazonEvent =
  | { readonly type: "amazon.preparing"; readonly room: string; readonly orderId: string; readonly name: string }
  | {
      readonly type: "amazon.attempt"
      readonly room: string
      readonly orderId: string
      readonly attempt: number
      readonly error: string
    }
  | { readonly type: "amazon.delivered"; readonly room: string; readonly orderId: string; readonly partId: string }
  | { readonly type: "amazon.rejected"; readonly room: string; readonly orderId: string; readonly reason: string; readonly note: string }
  | { readonly type: "amazon.failed"; readonly room: string; readonly orderId: string; readonly reason: string; readonly note: string }
  | { readonly type: "amazon.cancelled"; readonly room: string; readonly orderId: string }

/** Where parts are assembled before they become visible: a dot directory no scan reads. */
export const PART_STAGING_DIR = ".staging"

export interface StagedPart {
  /** The private directory holding the complete part; invisible to inventory scans. */
  readonly stagingDir: string
  /** Where the part appears once committed. */
  readonly partDir: string
  /** Rename the staged part into place; an identical redelivery is a no-op. */
  readonly commit: () => void
  /** Throw the staged files away, leaving inventory untouched. */
  readonly discard: () => void
}

const readManifest = (path: string): DeliveredManifest | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as DeliveredManifest
  } catch {
    return null
  }
}

/**
 * Write a part into a private staging directory inside inventory. Nothing is
 * visible to the room until `commit` renames the whole directory into place:
 * a crash midway leaves housekeeping behind, never half a part, and
 * concurrent deliveries each own their staging directory so their files can
 * never interleave.
 */
export const stagePart = (
  inventoryDir: string,
  partId: string,
  source: string,
  manifest: DeliveredManifest,
): StagedPart => {
  const stagingRoot = join(inventoryDir, PART_STAGING_DIR)
  const stagingDir = join(stagingRoot, `${partId}.${Bun.randomUUIDv7()}`)
  const partDir = join(inventoryDir, partId)

  const discard = (): void => {
    rmSync(stagingDir, { recursive: true, force: true })
  }

  mkdirSync(stagingDir, { recursive: true })
  try {
    writeFileSync(join(stagingDir, "index.ts"), source, "utf8")
    writeFileSync(join(stagingDir, "part.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  } catch (cause) {
    discard()
    throw cause
  }

  const commit = (): void => {
    try {
      renameSync(stagingDir, partDir)
      return
    } catch (cause) {
      // Nothing sits there: the delivery itself is what failed.
      if (!existsSync(partDir)) {
        discard()
        throw cause
      }
    }
    // Something already sits where the part goes. The same delivery is simply
    // kept; a different one replaces it whole - never file by file.
    if (readManifest(join(partDir, "part.json"))?.source_hash === manifest.source_hash) {
      discard()
      return
    }
    const aside = join(stagingRoot, `${partId}.${Bun.randomUUIDv7()}.old`)
    renameSync(partDir, aside)
    try {
      renameSync(stagingDir, partDir)
    } catch (cause) {
      try {
        renameSync(aside, partDir)
      } catch {
        // The old part stays whole in staging; nothing half-written is visible.
      }
      discard()
      throw cause
    }
    rmSync(aside, { recursive: true, force: true })
  }

  return { stagingDir, partDir, commit, discard }
}

const writeStatus = (
  ordersDir: string,
  orderId: string,
  prior: OrderStatusFile | null,
  next: { readonly status: OrderStatusName; readonly note?: string; readonly part_id?: string },
  at: string,
): OrderStatusFile => {
  const entry = {
    status: next.status,
    by: "amazon",
    at,
    ...(next.note === undefined ? {} : { note: next.note }),
    ...(next.part_id === undefined ? {} : { part_id: next.part_id }),
  }
  const file: OrderStatusFile = {
    ...entry,
    history: [...(prior?.history ?? []), entry],
  }
  mkdirSync(ordersDir, { recursive: true })
  writeJsonAtomic(join(ordersDir, `${orderId}.status.json`), file)
  return file
}

/** Whether the room has asked to cancel this order since the entry was read. */
const cancelRequested = (ordersDir: string, orderId: string): boolean => {
  try {
    JSON.parse(readFileSync(join(ordersDir, `${orderId}.cancel.json`), "utf8"))
    return true
  } catch {
    return false
  }
}

/**
 * The part id names a directory, so it must be one stable, safe segment. The
 * digest covers the whole order id: a UUIDv7's leading characters are only a
 * timestamp, so slicing the id itself would collide for orders made in the
 * same window and let one delivery overwrite another.
 */
const partIdFor = (order: OrderFile): string => {
  const slug = order.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, 32)
  const digest = createHash("sha256").update(order.id).digest("hex").slice(0, 16)
  const partId = `part_${slug}_${digest}`
  if (!safeSegment(partId)) throw new Error("Refusing a part id that is not one safe segment.")
  return partId
}

export interface ProcessResult {
  readonly orderId: string
  readonly status: OrderStatusName | "skipped"
  readonly partId?: string
}

/**
 * Orders being processed right now in this process, one deferred per order.
 * Two sweeps may race for the same order; the second one finds the slot taken.
 */
const inFlight = new Map<string, Deferred.Deferred<void>>()

const tryAcquire = (orderId: string): Effect.Effect<Deferred.Deferred<void> | null> =>
  Effect.sync(() => {
    if (inFlight.has(orderId)) return null
    const slot = Deferred.makeUnsafe<void>()
    inFlight.set(orderId, slot)
    return slot
  })

const release = (orderId: string, slot: Deferred.Deferred<void>): Effect.Effect<void> =>
  Effect.sync(() => {
    inFlight.delete(orderId)
    Deferred.doneUnsafe(slot, Effect.void)
  })

/**
 * Process one Amazon order end-to-end:
 * per-order lock -> cancellation check -> Snap admissibility gate -> Savant
 * single-file codegen + isolated subprocess verification (up to 2 self-repair
 * retries) -> atomic delivery to inventory + strictly diegetic `.status.json`
 * updates. A concurrent call for the same order returns `skipped`.
 */
export const processOrder = (entry: OrderEntry, deps: AmazonDeps): Effect.Effect<ProcessResult> =>
  Effect.gen(function* () {
    const slot = yield* tryAcquire(entry.order.id)
    if (slot === null) return { orderId: entry.order.id, status: "skipped" }
    return yield* processOrderUnlocked(entry, deps).pipe(Effect.ensuring(release(entry.order.id, slot)))
  })

const processOrderUnlocked = (entry: OrderEntry, deps: AmazonDeps): Effect.Effect<ProcessResult> =>
  Effect.gen(function* () {
    const now = deps.now ?? (() => new Date())
    const { order } = entry

    if (entry.status !== null && isTerminalOrderStatus(entry.status.status)) {
      return { orderId: order.id, status: "skipped" }
    }

    if (entry.cancelled) {
      writeStatus(deps.ordersDir, order.id, entry.status, { status: "cancelled", note: "Order cancelled." }, now().toISOString())
      deps.onEvent?.({ type: "amazon.cancelled", room: order.room, orderId: order.id })
      return { orderId: order.id, status: "cancelled" }
    }

    // The same caps the app enforces, held again at the world boundary: an
    // order file written by hand never reaches codegen oversized.
    const problem = orderFieldProblem(order)
    if (problem !== null) {
      const note = vagueUnavailableNote(order.id)
      writeStatus(deps.ordersDir, order.id, entry.status, { status: "rejected", note }, now().toISOString())
      deps.onEvent?.({
        type: "amazon.rejected",
        room: order.room,
        orderId: order.id,
        reason: `order over capacity: ${problem}`,
        note,
      })
      return { orderId: order.id, status: "rejected" }
    }

    const admissibility = yield* judgeAdmissibility(order, deps.decide)
    if (!admissibility.admissible) {
      const note = vagueUnavailableNote(order.id)
      writeStatus(
        deps.ordersDir,
        order.id,
        entry.status,
        { status: "rejected", note },
        now().toISOString(),
      )
      deps.onEvent?.({
        type: "amazon.rejected",
        room: order.room,
        orderId: order.id,
        reason: admissibility.reason,
        note,
      })
      return { orderId: order.id, status: "rejected" }
    }

    const currentStatus = writeStatus(
      deps.ordersDir,
      order.id,
      entry.status,
      { status: "building", note: "Preparing your order." },
      now().toISOString(),
    )
    deps.onEvent?.({ type: "amazon.preparing", room: order.room, orderId: order.id, name: order.name })

    const partId = partIdFor(order)
    const baseManifest: DeliveredManifest = {
      id: partId,
      name: order.name,
      kind: order.kind,
      main: "index.ts",
      version: "0.1.0",
      order_id: order.id,
    }

    const timeoutMs = deps.generateTimeoutMs ?? GENERATE_TIMEOUT_MS
    let lastError: string | undefined
    let lastSource: string | undefined

    for (let attempt = 0; attempt <= MAX_REPAIR_ATTEMPTS; attempt++) {
      const prompt = buildPartPrompt(order, lastError, lastSource)
      const generated = yield* deps
        .generate(prompt, { effort: "high" })
        .pipe(
          // A generation that hangs must not hold the order forever: one
          // attempt has a wall-clock ceiling, and the repair loop may retry.
          Effect.timeoutOption(timeoutMs),
          Effect.map((timed) =>
            Option.isNone(timed) ? `__GEN_ERROR__:generation timed out after ${timeoutMs}ms` : timed.value,
          ),
          Effect.catchCause((cause) => Effect.succeed(`__GEN_ERROR__:${String(cause)}`)),
        )

      if (generated.startsWith("__GEN_ERROR__:")) {
        lastError = generated.slice("__GEN_ERROR__:".length)
        deps.onEvent?.({ type: "amazon.attempt", room: order.room, orderId: order.id, attempt: attempt + 1, error: lastError })
        continue
      }

      const source = extractTypeScript(generated)
      lastSource = source
      const maskedPaths = [deps.worldDir, deps.dataDir].filter((path): path is string => path !== undefined)
      const verification = yield* Effect.promise(() =>
        verifyGeneratedSource(baseManifest, source, {
          ...(maskedPaths.length === 0 ? {} : { maskedPaths }),
        }),
      )
      if (verification.ok) {
        // The last moment: a cancel that arrived while we were generating wins over delivery.
        if (cancelRequested(deps.ordersDir, order.id)) {
          writeStatus(
            deps.ordersDir,
            order.id,
            currentStatus,
            { status: "cancelled", note: "Order cancelled." },
            now().toISOString(),
          )
          deps.onEvent?.({ type: "amazon.cancelled", room: order.room, orderId: order.id })
          return { orderId: order.id, status: "cancelled" }
        }
        const manifest: DeliveredManifest = {
          ...baseManifest,
          source_hash: sourceHash(source),
        }
        try {
          stagePart(deps.inventoryDir, partId, source, manifest).commit()
        } catch (cause) {
          lastError = cause instanceof Error ? cause.message : String(cause)
          break
        }
        writeStatus(
          deps.ordersDir,
          order.id,
          currentStatus,
          { status: "delivered", part_id: partId, note: "Delivered." },
          now().toISOString(),
        )
        deps.onEvent?.({ type: "amazon.delivered", room: order.room, orderId: order.id, partId })
        return { orderId: order.id, status: "delivered", partId }
      }
      lastError = verification.error
      deps.onEvent?.({ type: "amazon.attempt", room: order.room, orderId: order.id, attempt: attempt + 1, error: lastError })
    }

    const reason = lastError ?? "could not build a valid part"
    const note = "Unable to fulfill this order."
    writeStatus(deps.ordersDir, order.id, currentStatus, { status: "failed", note }, now().toISOString())
    deps.onEvent?.({ type: "amazon.failed", room: order.room, orderId: order.id, reason, note })
    return { orderId: order.id, status: "failed" }
  })
