import { CryptoHasher } from "bun"
import { Cause, Effect, Exit, type Scope } from "effect"
import { readFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import * as partsSdk from "./sdk"
import type { ToolDefinition } from "../computer/app"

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
  if (segments.some((segment) => segment === "..")) return null
  return segments.join("/")
}

export const filePartSource = (inventoryDir: string): PartSource => {
  /** Every delivered manifest file, in directory-name order; an unreadable inventory is empty. */
  const manifestFiles = (): string[] => {
    try {
      return [...new Bun.Glob("*/part.json").scanSync({ cwd: inventoryDir, dot: true, followSymlinks: true })].sort()
    } catch {
      return []
    }
  }

  const readFile = (path: string): string | null => {
    try {
      return readFileSync(path, "utf8")
    } catch {
      return null
    }
  }

  return {
    list: () =>
      manifestFiles().flatMap((file) => {
        const manifest = readJson<DeliveredManifest>(join(inventoryDir, file))
        return manifest === null || typeof manifest.id !== "string" ? [] : [manifest]
      }),

    read: (partId) => {
      const directory = join(inventoryDir, partId)
      const manifest = readJson<DeliveredManifest>(join(directory, "part.json"))
      if (manifest === null || manifest.id !== partId) return null
      const entry = safeEntry(manifest.main)
      if (entry === null) return null
      const modulePath = join(directory, entry)
      const source = readFile(modulePath)
      if (source === null) return null
      // The manifest's word about its source is checked, never trusted.
      if (manifest.source_hash !== undefined && manifest.source_hash !== sourceHash(source)) return null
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
// The import allowlist
// ---------------------------------------------------------------------------

/**
 * The only bare modules a part may import: the harness's own part SDK (and
 * Effect, the runtime the SDK is written in). Everything else - `bun`,
 * `node:fs`, `node:child_process`, any npm package - is refused before the
 * module is ever evaluated.
 */
export const PART_IMPORT_ALLOWLIST: readonly string[] = ["dark/parts", "effect"]

/** The module specifiers a source imports, read by Bun's own parser. */
export const importSpecifiersOf = (source: string): readonly string[] => {
  const scanned = new Bun.Transpiler({ loader: "ts" }).scan(source)
  return scanned.imports.map((entry) => entry.path)
}

export interface ImportCheck {
  readonly ok: boolean
  /** Why it was refused, in one plain line; empty when it passed. */
  readonly reason: string
}

/**
 * Whether every import of a part is allowed: an allowlisted harness module, or
 * a relative file that stays inside the part's own directory. When the source
 * can read files, relative imports are followed too - a helper may not smuggle
 * in what the entry would have been refused for. An unparsable source is
 * refused, not guessed at.
 */
export const checkPartImports = (
  source: string,
  modulePath: string,
  readFile?: (path: string) => string | null,
): ImportCheck => {
  const directory = dirname(modulePath)
  const seen = new Set<string>()
  const pending: { readonly source: string; readonly path: string }[] = [{ source, path: modulePath }]
  let visited = 0

  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined || seen.has(current.path)) continue
    seen.add(current.path)
    if (++visited > 64) return { ok: false, reason: "it imports too many files to trust" }

    let specifiers: readonly string[]
    try {
      specifiers = importSpecifiersOf(current.source)
    } catch {
      return { ok: false, reason: "its source cannot be read" }
    }
    for (const specifier of specifiers) {
      if (PART_IMPORT_ALLOWLIST.includes(specifier)) continue
      if (!specifier.startsWith(".")) {
        return { ok: false, reason: `it imports ${specifier}, which is not a harness module` }
      }
      // Bun's own resolver finds the file the specifier means; when nothing is
      // on disk yet, the specifier's plain path is still checked for escaping.
      let target: string
      try {
        target = Bun.resolveSync(specifier, directory)
      } catch {
        target = resolve(directory, specifier)
      }
      const inside = relative(directory, target)
      if (inside !== "" && (inside.startsWith("..") || inside.startsWith(sep) || inside.startsWith("/"))) {
        return { ok: false, reason: `it imports ${specifier}, which leaves its own directory` }
      }
      if (readFile === undefined) continue
      // Follow the resolved file when it can be read: a helper may not smuggle
      // in what the entry would have been refused for.
      const text = readFile(target)
      if (text !== null) pending.push({ source: text, path: target })
    }
  }
  return { ok: true, reason: "" }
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
  /** Injectable for tests; defaults to importing the delivered file. */
  readonly importModule?: (path: string) => Promise<unknown>
  /** A part that cannot be loaded is reported, never fatal. */
  readonly onError?: (partId: string, message: string) => void
}

/** What a part module exports: `part` (or a default), one object of one kind. */
const exportedPart = (module: unknown): unknown => {
  if (typeof module !== "object" || module === null) return undefined
  const record = module as { part?: unknown; default?: unknown }
  return record.part ?? record.default
}

export type PartShape =
  | { readonly ok: true; readonly part: Part }
  | { readonly ok: false; readonly message: string }

const isTool = (value: unknown): value is ToolDefinition => {
  if (typeof value !== "object" || value === null) return false
  const tool = value as Partial<ToolDefinition>
  return typeof tool.name === "string" && tool.name.length > 0 && typeof tool.description === "string" && typeof tool.handler === "function"
}

/**
 * Whether a module really is the kind its manifest promises: a Sense starts, an
 * Actuator offers tools, a PromptSection renders. A mismatch is refused with
 * one plain line.
 */
export const validatePartShape = (manifest: DeliveredManifest, module: unknown): PartShape => {
  if (!(PART_KINDS as readonly string[]).includes(manifest.kind)) {
    return { ok: false, message: `it is a ${manifest.kind}, which is not a part kind` }
  }
  const exported = exportedPart(module)
  if (typeof exported !== "object" || exported === null) {
    return { ok: false, message: "it exports no part" }
  }
  const part = exported as Record<string, unknown>
  if (part.kind !== undefined && part.kind !== manifest.kind) {
    return { ok: false, message: `it is a ${String(part.kind)}, not a ${manifest.kind}` }
  }
  const name = typeof part.name === "string" && part.name.length > 0 ? part.name : manifest.name

  switch (manifest.kind as PartKind) {
    case "sense":
      if (typeof part.start !== "function") return { ok: false, message: "a sense must start" }
      return {
        ok: true,
        part: { kind: "sense", name, start: part.start as SensePart["start"] },
      }
    case "actuator": {
      if (!Array.isArray(part.tools) || part.tools.length === 0 || !part.tools.every(isTool)) {
        return { ok: false, message: "an actuator must offer tools" }
      }
      return { ok: true, part: { kind: "actuator", name, tools: part.tools } }
    }
    case "prompt-section": {
      if (typeof part.key !== "string" || part.key.length === 0) return { ok: false, message: "a prompt section needs a key" }
      if (typeof part.render !== "function") return { ok: false, message: "a prompt section must render" }
      const order = typeof part.order === "number" && Number.isFinite(part.order) ? part.order : 0
      return {
        ok: true,
        part: { kind: "prompt-section", name, key: part.key, order, render: part.render as PromptSectionPart["render"] },
      }
    }
  }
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
 * parts resolve the safe harness SDK both in dev and inside compiled binaries.
 */
export const registerPartsSdkPlugin = (): void => {
  if (sdkPluginRegistered) return
  sdkPluginRegistered = true
  Bun.plugin({
    name: "dark-parts-sdk",
    setup(build) {
      build.onResolve({ filter: /^dark\/parts$/ }, () => ({
        path: "dark/parts",
        namespace: "dark-sdk",
      }))
      build.onLoad({ filter: /^dark\/parts$/, namespace: "dark-sdk" }, () => ({
        exports: partsSdk,
        loader: "object",
      }))
    },
  })
}

export const makePartLoader = (options: PartLoaderOptions): PartLoader => {
  registerPartsSdkPlugin()
  const importModule = options.importModule ?? ((path: string) => import(pathToFileURL(path).href))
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
      if (delivered === null) return fail(partId, `No part ${partId} has been delivered to me.`)

      const readFile = options.source.readFile
      const checked = checkPartImports(
        delivered.source,
        delivered.modulePath,
        readFile === undefined ? undefined : (path) => readFile(path),
      )
      if (!checked.ok) return fail(partId, `Part ${partId} cannot be loaded: ${checked.reason}.`)

      const attempt = yield* Effect.exit(
        Effect.tryPromise({
          try: () => importModule(delivered.modulePath),
          catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
        }),
      )
      if (Exit.isFailure(attempt)) {
        options.onError?.(partId, `Part ${partId} cannot be loaded: ${Cause.pretty(attempt.cause)}.`)
        return { ok: false, message: `Part ${partId} cannot be loaded.` }
      }
      const module: unknown = attempt.value

      const shape = validatePartShape(delivered.manifest, module)
      if (!shape.ok) return fail(partId, `Part ${partId} cannot be worn: ${shape.message}.`)

      options.registry.set(partId, true, at)
      const record = options.registry.get(partId) ?? { partId, active: true, activatedAt: at }
      const attached: LoadedPart = { record, manifest: delivered.manifest, part: shape.part }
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
