import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  checkPartImports,
  filePartSource,
  inMemoryParts,
  makePartLoader,
  storedParts,
  validatePartShape,
  type DeliveredManifest,
  type DeliveredPart,
  type LoadedPart,
} from "../src/computer/parts"
import { makeMemory } from "../src/memory/memory"

const AT = "2026-12-19T12:00:00.000Z"
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), "dark-parts-"))
  dirs.push(root)
  return root
}

describe("parts: the import allowlist", () => {
  const at = "/world/inventory/part_eye/index.ts"

  test("harness modules and files inside the part are allowed", () => {
    expect(checkPartImports(`import { Effect } from "effect"`, at).ok).toBe(true)
    expect(checkPartImports(`import type { Part } from "dark/parts"\nimport { helper } from "./helper"`, at).ok).toBe(
      true,
    )
    expect(checkPartImports(`import { sibling } from "./nested/thing"`, at).ok).toBe(true)
  })

  test("the host and the outside world are refused by name", () => {
    for (const forbidden of ["bun", "node:fs", "node:child_process", "node:net", "lodash"]) {
      const check = checkPartImports(`import { x } from "${forbidden}"`, at)
      expect(check.ok).toBe(false)
      expect(check.reason).toContain(forbidden)
    }
  })

  test("a relative import may not leave the part's own directory", () => {
    expect(checkPartImports(`import { escape } from "../outside"`, at).ok).toBe(false)
    expect(checkPartImports(`import { escape } from "../../../src/memory/memory"`, at).ok).toBe(false)
  })

  test("a helper inside the part cannot smuggle in what the entry was refused", () => {
    const files: Record<string, string> = {
      "/world/inventory/part_eye/index.ts": `import { helper } from "./helper"`,
      "/world/inventory/part_eye/helper.ts": `import { readFileSync } from "node:fs"`,
    }
    const readFile = (path: string): string | null => files[path] ?? null

    expect(checkPartImports(files["/world/inventory/part_eye/index.ts"] as string, at, readFile).ok).toBe(false)
    // Without the source of the helper, only the entry can be checked.
    expect(checkPartImports(files["/world/inventory/part_eye/index.ts"] as string, at).ok).toBe(true)
  })
})

describe("parts: the shape of a delivered module", () => {
  const manifest = (kind: string): DeliveredManifest => ({ id: "part_a", name: "weather eye", kind })

  test("each kind must really be implemented", () => {
    expect(validatePartShape(manifest("sense"), { part: { start: () => Effect.void } }).ok).toBe(true)
    expect(validatePartShape(manifest("sense"), { part: { tools: [] } }).ok).toBe(false)

    expect(
      validatePartShape(manifest("actuator"), {
        part: { tools: [{ name: "eye.look", description: "Look.", handler: () => Effect.succeed({ content: "" }) }] },
      }).ok,
    ).toBe(true)
    expect(validatePartShape(manifest("actuator"), { part: { tools: [] } }).ok).toBe(false)

    expect(validatePartShape(manifest("prompt-section"), { part: { key: "mood", render: () => "calm" } }).ok).toBe(
      true,
    )
    expect(validatePartShape(manifest("prompt-section"), { part: { key: "mood" } }).ok).toBe(false)
  })

  test("a part cannot claim a kind other than its manifest's", () => {
    expect(validatePartShape(manifest("sense"), { part: { kind: "actuator", tools: [] } }).ok).toBe(false)
    expect(validatePartShape(manifest("shell"), { part: {} }).ok).toBe(false)
    expect(validatePartShape(manifest("sense"), {}).ok).toBe(false)
  })
})

describe("parts: the loader", () => {
  const manifest: DeliveredManifest = { id: "part_eye", name: "weather eye", kind: "sense" }
  const senseModule = { part: { kind: "sense", name: "weather eye", start: () => Effect.void } }

  const delivered = (patch: Partial<DeliveredPart> = {}): DeliveredPart => ({
    manifest,
    modulePath: "/world/inventory/part_eye/index.ts",
    source: `export const part = { kind: "sense", name: "weather eye", start: () => {} }`,
    ...patch,
  })

  const sourceOf = (...parts: readonly DeliveredPart[]) => ({
    list: () => parts.map((part) => part.manifest),
    read: (id: string) => parts.find((part) => part.manifest.id === id) ?? null,
  })

  test("activating a delivered part validates it, records it and attaches it once", async () => {
    const registry = inMemoryParts()
    const loaded: LoadedPart[] = []
    const loader = makePartLoader({
      source: sourceOf(delivered()),
      registry,
      hooks: {
        load: (part) => Effect.sync(() => void loaded.push(part)),
        unload: () => Effect.void,
      },
      importModule: async () => senseModule,
    })

    const outcome = await Effect.runPromise(loader.activate("part_eye", AT))
    expect(outcome.ok).toBe(true)
    expect(registry.get("part_eye")).toEqual({ partId: "part_eye", active: true, activatedAt: AT })
    expect(loaded.map((part) => part.part.kind)).toEqual(["sense"])

    // Already worn: the same part, not a second load.
    await Effect.runPromise(loader.activate("part_eye", "later"))
    expect(loaded).toHaveLength(1)
  })

  test("a part that imports the host is refused before it is ever evaluated", async () => {
    let imported = 0
    const registry = inMemoryParts()
    const loader = makePartLoader({
      source: sourceOf(
        delivered({ source: `import { readFileSync } from "node:fs"\nexport const part = { start: () => {} }` }),
      ),
      registry,
      hooks: { load: () => Effect.void, unload: () => Effect.void },
      importModule: async () => {
        imported += 1
        return senseModule
      },
    })

    const outcome = await Effect.runPromise(loader.activate("part_eye", AT))
    expect(outcome.ok).toBe(false)
    expect(imported).toBe(0)
    expect(registry.get("part_eye")).toBeUndefined()
  })

  test("a module that is not its promised kind is refused and not recorded", async () => {
    const registry = inMemoryParts()
    const loader = makePartLoader({
      source: sourceOf(delivered()),
      registry,
      hooks: { load: () => Effect.void, unload: () => Effect.void },
      importModule: async () => ({ part: { tools: [] } }),
    })

    const outcome = await Effect.runPromise(loader.activate("part_eye", AT))
    expect(outcome.ok).toBe(false)
    expect(registry.get("part_eye")).toBeUndefined()
  })

  test("an undelivered part cannot be worn", async () => {
    const loader = makePartLoader({
      source: sourceOf(),
      registry: inMemoryParts(),
      hooks: { load: () => Effect.void, unload: () => Effect.void },
      importModule: async () => senseModule,
    })

    const outcome = await Effect.runPromise(loader.activate("part_ghost", AT))
    expect(outcome.ok).toBe(false)
  })

  test("restoring puts back on whatever the mind still wears", async () => {
    const registry = inMemoryParts([{ partId: "part_eye", active: true, activatedAt: AT }])
    const loaded: string[] = []
    const loader = makePartLoader({
      source: sourceOf(delivered()),
      registry,
      hooks: {
        load: (part) => Effect.sync(() => void loaded.push(part.record.partId)),
        unload: () => Effect.void,
      },
      importModule: async () => senseModule,
    })

    await Effect.runPromise(loader.restore())
    expect(loaded).toEqual(["part_eye"])
  })

  test("deactivating detaches and records it as inactive", async () => {
    const registry = inMemoryParts()
    let unloaded = 0
    const loader = makePartLoader({
      source: sourceOf(delivered()),
      registry,
      hooks: {
        load: () => Effect.void,
        unload: () => Effect.sync(() => void (unloaded += 1)),
      },
      importModule: async () => senseModule,
    })

    await Effect.runPromise(loader.activate("part_eye", AT))
    const outcome = await Effect.runPromise(loader.deactivate("part_eye", "2026-12-20T00:00:00.000Z"))

    expect(outcome.ok).toBe(true)
    expect(unloaded).toBe(1)
    expect(registry.get("part_eye")?.active).toBe(false)
  })
})

describe("parts: inventory as a source", () => {
  test("a delivered part is read from its manifest and entry file", () => {
    const root = scratch()
    const partDir = join(root, "part_eye")
    mkdirSync(partDir, { recursive: true })
    writeFileSync(join(partDir, "part.json"), JSON.stringify({ id: "part_eye", name: "eye", kind: "sense", main: "main.ts" }))
    writeFileSync(join(partDir, "main.ts"), `export const part = { start: () => {} }`)

    const source = filePartSource(root)
    expect(source.list().map((entry) => entry.id)).toEqual(["part_eye"])
    const read = source.read("part_eye")
    expect(read?.modulePath).toBe(join(partDir, "main.ts"))
    expect(read?.source).toContain("export const part")
  })

  test("a manifest that points outside its directory is refused", () => {
    const root = scratch()
    const partDir = join(root, "part_eye")
    mkdirSync(partDir, { recursive: true })
    writeFileSync(join(partDir, "part.json"), JSON.stringify({ id: "part_eye", name: "eye", kind: "sense", main: "../escape.ts" }))
    writeFileSync(join(root, "escape.ts"), `export const part = {}`)

    expect(filePartSource(root).read("part_eye")).toBeNull()
  })
})

describe("parts: the mind remembers the body", () => {
  test("parts persist across registries, and a detach keeps the activation time", () => {
    const memory = makeMemory()
    const first = storedParts(memory)
    first.set("part_eye", true, AT)
    expect(first.get("part_eye")).toEqual({ partId: "part_eye", active: true, activatedAt: AT })

    const second = storedParts(memory)
    expect(second.all()).toHaveLength(1)
    second.set("part_eye", false, "2026-12-20T00:00:00.000Z")
    expect(second.get("part_eye")).toEqual({ partId: "part_eye", active: false, activatedAt: AT })
  })

  test("durable counters are kept by key", () => {
    const memory = makeMemory()
    expect(memory.readCounter("amazon.request")).toBeNull()

    memory.writeCounter("amazon.request", `{"day":"2026-12-19","used":1,"lastBeat":4}`)
    expect(memory.readCounter("amazon.request")).toBe(`{"day":"2026-12-19","used":1,"lastBeat":4}`)
  })
})
