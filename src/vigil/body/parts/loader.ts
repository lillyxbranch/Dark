import { CryptoHasher } from "bun"
import { Cause, Effect, Exit, type Scope } from "effect"
import { readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { resolveInside, safeSegment } from "../../../shared/path"
import { partSdk } from "./sdk"
import type { ToolDefinition } from "../computer/app"
import type { PartHost } from "./host"
import { checkPartSource } from "./sandbox"
import { shadowedBy } from "./validate"

export {
  MAX_PART_SOURCE_BYTES,
  PART_BANNED_IDENTIFIERS,
  PART_CALL_TIMEOUT_MS,
  PART_IMPORT_ALLOWLIST,
  PART_MAX_OUTPUT_BYTES,
  PART_MAX_STATE_BYTES,
  PART_QUARANTINE_THRESHOLD,
  PART_SENSE_QUEUE_CAPACITY,
  capPartOutput,
  checkPartImports,
  checkPartSource,
  createBoundedStore,
  guardPart,
  importSpecifiersOf,
  makeFaultCounter,
  type BoundedPartStore,
  type FaultCounter,
  type ImportCheck,
  type PartGuardOptions,
  type SourceCheck,
} from "./sandbox"
export { shadowedBy, validatePartShape, type PartShadow, type PartShape } from "./validate"
export { safeOrderId, safeSegment } from "../../../shared/path"

/**
 * The parts I wear.
 *
 * The world builds parts and delivers them to inventory; whether one is
 * attached to me is my own decision, recorded in the room's database so the
 * body survives a restart. A part is a module of exactly one kind - a Sense, an
 * Actuator or a PromptSection - and it is loaded only after its imports have
 * passed the harness SDK allowlist and its shape has been checked against its
 * kind. Nothing here trusts the builder's output.
 */

export type PartKind = "sense" | "actuator" | "prompt-section"

/** The diegetic refusal when parts cannot load at all: never says why. */
export const NOTHING_WEARABLE = "Nothing new can be worn right now."

export const PART_KINDS: readonly PartKind[] = ["sense", "actuator", "prompt-section"]

export interface PartRecord {
  readonly partId: string
  readonly active: boolean
  /** ISO timestamp of the last activation, `null` when never activated. */
  readonly activatedAt: string | null
}

export interface PartsRegistry {
  readonly all: () => readonly PartRecord[]
  readonly get: (partId: string) => PartRecord | undefined
  readonly set: (partId: string, active: boolean, at: string) => void
}

/** The registry a fresh room starts with; the room's mind backs the real one. */
export const inMemoryParts = (initial: readonly PartRecord[] = []): PartsRegistry => {
  const records = new Map(initial.map((record) => [record.partId, record]))
  return {
    all: () => [...records.values()],
    get: (partId) => records.get(partId),
    set: (partId, active, at) => {
      const prior = records.get(partId)
      records.set(partId, {
        partId,
        active,
        activatedAt: active ? at : (prior?.activatedAt ?? null),
      })
    },
  }
}

/** Durable part records: the mind's `parts` table (or any store shaped like it). */
export interface PartsStorage {
  readonly parts: () => readonly PartRecord[]
  readonly setPart: (partId: string, active: boolean, activatedAt: string | null) => PartRecord
}

/** A registry over durable storage: attachment survives a restart. */
export const storedParts = (storage: PartsStorage): PartsRegistry => ({
  all: () => storage.parts(),
  get: (partId) => storage.parts().find((record) => record.partId === partId),
  set: (partId, active, at) => {
    const prior = storage.parts().find((record) => record.partId === partId)
    storage.setPart(partId, active, active ? at : (prior?.activatedAt ?? null))
  },
})

// ---------------------------------------------------------------------------
// What a part is, once loaded
// ---------------------------------------------------------------------------

/** One thing a prompt section may render from; deliberately plain data. */
export interface PromptSectionState {
  readonly moment: {
    readonly worldBeat: number
    readonly localBeat: number
    readonly day: string
    readonly wall: string
  }
  readonly drives: Readonly<Record<string, number>>
  readonly inbox: readonly string[]
}

/** A part that brings the world in: it starts a source and stops with its scope. */
export interface SensePart {
  readonly kind: "sense"
  readonly name: string
  readonly start: (emit: (text: string) => Effect.Effect<void>) => Effect.Effect<void, never, Scope.Scope>
}

/** A part that extends my hands: tools, namespaced by the part's name. */
export interface ActuatorPart {
  readonly kind: "actuator"
  readonly name: string
  readonly tools: readonly ToolDefinition[]
}

/** A part that changes how my moment is assembled. */
export interface PromptSectionPart {
  readonly kind: "prompt-section"
  readonly name: string
  readonly key: string
  readonly order: number
  readonly render: (state: PromptSectionState) => string
}

export type Part = SensePart | ActuatorPart | PromptSectionPart

// ---------------------------------------------------------------------------
// The inventory side: what the world delivered
// ---------------------------------------------------------------------------

/** The manifest a delivered part carries (`part.json`). */
export interface DeliveredManifest {
  readonly id: string
  readonly name: string
  readonly kind: string
  /** The module entry file inside the part's directory; defaults to index.ts. */
  readonly main?: string
  readonly version?: string
  readonly order_id?: string
  /** The sha256 hex of the module source. A delivered part without one is refused. */
  readonly source_hash?: string
}

/** One delivered part as it sits in inventory: its manifest and its source. */
export interface DeliveredPart {
  readonly manifest: DeliveredManifest
  /** Absolute path of the module entry file. */
  readonly modulePath: string
  readonly source: string
}

/** What the loader reads: the inventory, mounted read-only for the room. */
export interface PartSource {
  readonly list: () => readonly DeliveredManifest[]
  readonly read: (partId: string) => DeliveredPart | null
  /** Read one file of a delivered part, for walking its relative imports. */
  readonly readFile?: (path: string) => string | null
}

const readJson = <A>(path: string): A | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as A
  } catch {
    return null
  }
}

/** A part file must stay inside its own directory: no absolute paths, no escaping. */
const safeEntry = (main: string | undefined): string | null => {
  const entry = main ?? "index.ts"
  if (entry.length === 0 || entry.startsWith("/") || entry.includes("\0")) return null
  const segments = entry.split(/[\\/]/)
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null
  return segments.join("/")
}

export const filePartSource = (inventoryDir: string): PartSource => {
  /** Every delivered manifest file, in directory-name order; an unreadable inventory is empty. */
  const manifestFiles = (): string[] => {
    try {
      return [...new Bun.Glob("*/part.json").scanSync({ cwd: inventoryDir, dot: false, followSymlinks: false })].sort()
    } catch {
      return []
    }
  }

  /** Read one file of the inventory, refusing anything that resolves outside it. */
  const readFile = (path: string): string | null => {
    const inside = resolveInside(inventoryDir, isAbsolute(path) ? path : join(inventoryDir, path))
    if (inside === null) return null
    try {
      return readFileSync(inside, "utf8")
    } catch {
      return null
    }
  }

  return {
    list: () =>
      manifestFiles().flatMap((file) => {
        const manifestPath = resolveInside(inventoryDir, join(inventoryDir, file))
        if (manifestPath === null) return []
        const manifest = readJson<DeliveredManifest>(manifestPath)
        return manifest === null || typeof manifest.id !== "string" || !safeSegment(manifest.id) ? [] : [manifest]
      }),

    read: (partId) => {
      // The id names a directory: one safe segment or nothing is read at all.
      if (!safeSegment(partId)) return null
      const directory = join(inventoryDir, partId)
      const manifestPath = resolveInside(inventoryDir, join(directory, "part.json"))
      if (manifestPath === null) return null
      const manifest = readJson<DeliveredManifest>(manifestPath)
      if (manifest === null || manifest.id !== partId) return null
      const entry = safeEntry(manifest.main)
      if (entry === null) return null
      const modulePath = join(directory, entry)
      if (resolveInside(inventoryDir, modulePath) === null) return null
      const source = readFile(modulePath)
      if (source === null) return null
      // The manifest's word about its source is checked, never trusted: a
      // delivered part without a hash cannot prove what it is, so it is refused.
      if (manifest.source_hash === undefined || manifest.source_hash !== sourceHash(source)) return null
      return { manifest, modulePath, source }
    },

    readFile,
  }
}

/** The sha256 hex of a delivered part's source: what its manifest's `source_hash` records. */
export const sourceHash = (source: string): string => {
  const hasher = new CryptoHasher("sha256")
  hasher.update(source)
  return hasher.digest("hex")
}

// ---------------------------------------------------------------------------
// Loading and attachment
// ---------------------------------------------------------------------------

/** One part of my body, loaded and attached. */
export interface LoadedPart {
  readonly record: PartRecord
  readonly manifest: DeliveredManifest
  readonly part: Part
}

export type PartLoad =
  | { readonly ok: true; readonly loaded: LoadedPart }
  | { readonly ok: false; readonly message: string }

/** What the room does when a part comes or goes: register it in the body. */
export interface PartHooks {
  readonly load: (part: LoadedPart) => Effect.Effect<void>
  readonly unload: (part: LoadedPart) => Effect.Effect<void>
}

/** The body as the Amazon app sees it: attach, detach, and know what is worn. */
export interface PartsBody {
  readonly all: () => readonly PartRecord[]
  readonly get: (partId: string) => PartRecord | undefined
  readonly activate: (partId: string, at: string) => Effect.Effect<PartLoad>
  readonly deactivate: (partId: string, at: string) => Effect.Effect<PartLoad>
}

export interface PartLoader extends PartsBody {
  readonly loaded: () => readonly LoadedPart[]
  /** Attach every part the mind says is active - at boot, after a hot-swap. */
  readonly restore: () => Effect.Effect<void>
}

export interface PartLoaderOptions {
  readonly source: PartSource
  readonly registry: PartsRegistry
  readonly hooks: PartHooks
  /** The isolate that evaluates and runs delivered parts; the loader never imports one. */
  readonly host: PartHost
  /** A part that cannot be loaded is reported, never fatal. */
  readonly onError?: (partId: string, message: string) => void
}

/**
 * The body's loader: it reads delivered parts from inventory, refuses anything
 * whose imports or shape break the room's law, and only then attaches it.
 *
 * Activation is recorded in the mind first and the hooks run after, so a part
 * that fails to attach is detached again rather than left half-worn.
 */
let sdkPluginRegistered = false

/**
 * Register the runtime `dark/parts` virtual module so dynamically imported
 * parts resolve the safe part SDK under `bun run dark` and `bun test`.
 */
export const registerPartsSdkPlugin = (): void => {
  if (sdkPluginRegistered) return
  sdkPluginRegistered = true
  // A part sees the deeply frozen SDK snapshot: it can neither replace a
  // constructor for itself nor patch one for another part. The snapshot is a
  // plain object because a module namespace can never be frozen.
  const frozenSdk = Object.freeze({ ...partSdk, partSdk })
  Bun.plugin({
    name: "dark-parts-sdk",
    setup(build) {
      build.onResolve({ filter: /^dark\/parts$/ }, () => ({
        path: "dark/parts",
        namespace: "dark-sdk",
      }))
      build.onLoad({ filter: /^dark\/parts$/, namespace: "dark-sdk" }, () => ({
        exports: frozenSdk,
        loader: "object",
      }))
    },
  })
}

export const makePartLoader = (options: PartLoaderOptions): PartLoader => {
  registerPartsSdkPlugin()
  const loaded = new Map<string, LoadedPart>()

  const fail = (partId: string, message: string): PartLoad => {
    options.onError?.(partId, message)
    return { ok: false, message }
  }

  const activate = (partId: string, at: string): Effect.Effect<PartLoad> =>
    Effect.gen(function* () {
      const worn = loaded.get(partId)
      if (worn !== undefined) return { ok: true, loaded: worn }

      const delivered = options.source.read(partId)
      if (delivered === null) return fail(partId, `No item ${partId} in inventory.`)

      const checked = checkPartSource(delivered.source)
      if (!checked.ok) {
        options.onError?.(partId, `Part ${partId} refused by sandbox: ${checked.reason}.`)
        return { ok: false, message: `Item ${partId} could not be connected.` }
      }

      // Evaluation and shape validation happen in the host, never here: Dark
      // never imports part code into its own process.
      const hosted = yield* Effect.exit(options.host.load(delivered))
      if (Exit.isFailure(hosted)) {
        options.onError?.(partId, `Part ${partId} lost its host: ${Cause.pretty(hosted.cause)}.`)
        return { ok: false, message: `Item ${partId} could not be connected.` }
      }
      if (!hosted.value.ok) {
        options.onError?.(partId, `Part ${partId} refused by the host: ${hosted.value.reason}.`)
        return {
          ok: false,
          message: hosted.value.unavailable ? NOTHING_WEARABLE : `Item ${partId} could not be connected.`,
        }
      }
      const part = hosted.value.part

      // A part extends the body, it never replaces a piece of it: a shadowed
      // app, tool or prompt key is refused before anything is recorded.
      const shadow = shadowedBy(
        part,
        [...loaded.values()].map((worn) => worn.part),
      )
      if (shadow !== null) {
        yield* options.host.unload(partId).pipe(Effect.catchCause(() => Effect.void))
        options.onError?.(partId, `Part ${partId} was refused: ${shadow.reason}.`)
        return { ok: false, message: shadow.message }
      }

      options.registry.set(partId, true, at)
      const record = options.registry.get(partId) ?? { partId, active: true, activatedAt: at }
      const attached: LoadedPart = { record, manifest: delivered.manifest, part }
      loaded.set(partId, attached)
      yield* options.hooks.load(attached).pipe(
        Effect.catchCause(() =>
          Effect.gen(function* () {
            loaded.delete(partId)
            options.registry.set(partId, false, at)
            options.onError?.(partId, `Part ${partId} could not be attached.`)
          }),
        ),
      )
      return loaded.has(partId)
        ? { ok: true, loaded: attached }
        : { ok: false, message: `Part ${partId} could not be attached.` }
    })

  const deactivate = (partId: string, at: string): Effect.Effect<PartLoad> =>
    Effect.gen(function* () {
      const worn = loaded.get(partId)
      if (worn === undefined) {
        options.registry.set(partId, false, at)
        return { ok: false, message: `Part ${partId} is not active.` }
      }
      yield* options.hooks.unload(worn).pipe(Effect.catchCause(() => Effect.void))
      yield* options.host.unload(partId).pipe(Effect.catchCause(() => Effect.void))
      loaded.delete(partId)
      options.registry.set(partId, false, at)
      return { ok: true, loaded: worn }
    })

  const restore = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const record of options.registry.all()) {
        if (!record.active) continue
        // A part that cannot be loaded now is reported by activate; the record
        // stays active so the next boot tries again.
        yield* activate(record.partId, record.activatedAt ?? new Date().toISOString())
      }
    })

  return {
    all: () => options.registry.all(),
    get: (partId) => options.registry.get(partId),
    loaded: () => [...loaded.values()],
    activate,
    deactivate,
    restore,
  }
}

/** A body over a plain registry with no module loading: for tests and bare rooms. */
export const registryBody = (registry: PartsRegistry): PartsBody => ({
  all: () => registry.all(),
  get: (partId) => registry.get(partId),
  activate: (partId, at) =>
    Effect.sync(() => {
      registry.set(partId, true, at)
      return {
        ok: true as const,
        loaded: {
          record: registry.get(partId)!,
          manifest: { id: partId, name: partId, kind: "actuator" },
          part: { kind: "actuator" as const, name: partId, tools: [] },
        },
      }
    }),
  deactivate: (partId, at) =>
    Effect.sync(() => {
      registry.set(partId, false, at)
      return {
        ok: true as const,
        loaded: {
          record: registry.get(partId)!,
          manifest: { id: partId, name: partId, kind: "actuator" },
          part: { kind: "actuator" as const, name: partId, tools: [] },
        },
      }
    }),
})
