import { Effect } from "effect"
import { mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { orderFieldProblem, type OrderEntry, type OrderFile } from "../../../vigil/body/computer/apps/amazon"
import { sourceHash, type DeliveredManifest } from "../../../vigil/body/parts/loader"
import type { Decide } from "../../../vigil/mind/subconscious"
import type { ReasoningEffort } from "../../../vigil/mind/tick/ports"
import type { OrderStatusFile, OrderStatusName } from "../orders/watcher"
import { judgeAdmissibility, vagueUnavailableNote } from "./admissibility"
import { buildPartPrompt, extractTypeScript } from "./prompt"
import { verifyGeneratedSource } from "./verify"

export const MAX_REPAIR_ATTEMPTS = 2

export interface AmazonDeps {
  readonly ordersDir: string
  readonly inventoryDir: string
  /** The world volume; verification's sandbox masks it from generated parts. */
  readonly worldDir?: string
  readonly generate: (prompt: string, options?: { readonly effort?: ReasoningEffort }) => Effect.Effect<string, unknown>
  readonly decide?: Decide
  readonly now?: () => Date
  readonly onEvent?: (event: AmazonEvent) => void
}

export type AmazonEvent =
  | { readonly type: "amazon.preparing"; readonly room: string; readonly orderId: string; readonly name: string }
  | { readonly type: "amazon.delivered"; readonly room: string; readonly orderId: string; readonly partId: string }
  | { readonly type: "amazon.rejected"; readonly room: string; readonly orderId: string; readonly reason: string; readonly note: string }
  | { readonly type: "amazon.failed"; readonly room: string; readonly orderId: string; readonly reason: string; readonly note: string }
  | { readonly type: "amazon.cancelled"; readonly room: string; readonly orderId: string }

const TERMINAL: ReadonlySet<OrderStatusName> = new Set(["delivered", "rejected", "failed", "cancelled"])

const writeJsonAtomic = (path: string, value: unknown): void => {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, path)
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

const partIdFor = (order: OrderFile): string => {
  const slug = order.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, 32)
  const suffix = order.id.replace(/^ord_/, "").slice(0, 8)
  return `part_${slug}_${suffix}`
}

export interface ProcessResult {
  readonly orderId: string
  readonly status: OrderStatusName | "skipped"
  readonly partId?: string
}

/**
 * Process one Amazon order end-to-end:
 * cancellation check -> Snap admissibility gate -> Savant single-file codegen +
 * isolated subprocess verification (up to 2 self-repair retries) -> atomic
 * delivery to inventory + strictly diegetic `.status.json` updates.
 */
export const processOrder = (entry: OrderEntry, deps: AmazonDeps): Effect.Effect<ProcessResult> =>
  Effect.gen(function* () {
    const now = deps.now ?? (() => new Date())
    const { order } = entry

    if (entry.status !== null && TERMINAL.has(entry.status.status)) {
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

    let lastError: string | undefined
    let lastSource: string | undefined

    for (let attempt = 0; attempt <= MAX_REPAIR_ATTEMPTS; attempt++) {
      const prompt = buildPartPrompt(order, lastError, lastSource)
      const generated = yield* deps
        .generate(prompt, { effort: "high" })
        .pipe(Effect.catchCause((cause) => Effect.succeed(`__GEN_ERROR__:${String(cause)}`)))

      if (generated.startsWith("__GEN_ERROR__:")) {
        lastError = generated.slice("__GEN_ERROR__:".length)
        continue
      }

      const source = extractTypeScript(generated)
      lastSource = source
      const verification = yield* Effect.promise(() =>
        verifyGeneratedSource(baseManifest, source, {
          ...(deps.worldDir === undefined ? {} : { maskedPaths: [deps.worldDir] }),
        }),
      )
      if (verification.ok) {
        const partDir = join(deps.inventoryDir, partId)
        mkdirSync(partDir, { recursive: true })
        writeFileSync(join(partDir, "index.ts"), source, "utf8")
        const manifest: DeliveredManifest = {
          ...baseManifest,
          source_hash: sourceHash(source),
        }
        writeJsonAtomic(join(partDir, "part.json"), manifest)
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
    }

    const reason = lastError ?? "could not build a valid part"
    const note = "Unable to fulfill this order."
    writeStatus(deps.ordersDir, order.id, currentStatus, { status: "failed", note }, now().toISOString())
    deps.onEvent?.({ type: "amazon.failed", room: order.room, orderId: order.id, reason, note })
    return { orderId: order.id, status: "failed" }
  })
