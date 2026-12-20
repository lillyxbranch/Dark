import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MAX_PART_SOURCE_BYTES,
  checkPartImports,
  checkPartSource,
  createBoundedStore,
  filePartSource,
  guardPart,
  inMemoryParts,
  makePartLoader,
  sourceHash,
  storedParts,
  validatePartShape,
  type ActuatorPart,
  type DeliveredManifest,
  type DeliveredPart,
  type LoadedPart,
  type PromptSectionPart,
  type SensePart,
} from "../../../src/vigil/body/parts/loader"
import { inProcessHost } from "../../../src/vigil/body/parts/host"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { ADVERSARIAL_PART_SOURCES, VALID_PART_CORPUS } from "./parts-corpus"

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

describe("parts: single-file sandbox & resource limits", () => {
  const at = "/world/rooms/room-01/inventory/part_eye/index.ts"

  test("only dark/parts and effect are allowed; relative imports are refused (single-file rule)", () => {
    expect(checkPartImports(`import { Effect } from "effect"`, at).ok).toBe(true)
    expect(checkPartImports(`import type { Part } from "dark/parts"`, at).ok).toBe(true)
    expect(checkPartImports(`import { helper } from "./helper"`, at).ok).toBe(false)
    expect(checkPartImports(`import { escape } from "../../outside"`, at).ok).toBe(false)
  })

  test("the host and the outside world are refused by name", () => {
    for (const forbidden of ["bun", "node:fs", "node:child_process", "node:net", "lodash"]) {
      const check = checkPartImports(`import { x } from "${forbidden}"`, at)
      expect(check.ok).toBe(false)
      expect(check.reason).toContain(forbidden)
    }
  })

  test("banned globals, dynamic import, unbounded loops, and oversized source are refused", () => {
    expect(checkPartSource(`export const x = process.env`).ok).toBe(false)
    expect(checkPartSource(`export const x = Bun.file("/etc/passwd")`).ok).toBe(false)
    expect(checkPartSource(`export const x = fetch("https://example.com")`).ok).toBe(false)
    expect(checkPartSource(`export const x = eval("1+1")`).ok).toBe(false)
    expect(checkPartSource(`export const x = () => import("node:fs")`).ok).toBe(false)
    expect(checkPartSource(`export const x = () => { while (true) {} }`).ok).toBe(false)
    expect(checkPartSource("a".repeat(MAX_PART_SOURCE_BYTES + 1)).ok).toBe(false)
    // Harmless words inside strings/comments are NOT false positives
    expect(checkPartSource(`// process and fetch in a comment\nexport const label = "process data"`).ok).toBe(true)
  })

  test("bounded store enforces memory quota", () => {
    const store = createBoundedStore(64)
    expect(store.set("a", "small")).toBe(true)
    expect(store.get("a")).toBe("small")
    expect(store.set("big", "x".repeat(200))).toBe(false)
  })

  test("guardPart caps output, enforces timeout, and auto-quarantines after 3 consecutive faults", async () => {
    let quarantined = 0
    const badPart: ActuatorPart = {
      kind: "actuator",
      name: "flaky",
      tools: [
        {
          name: "flaky.boom",
          description: "Always fails",
          handler: () => Effect.die(new Error("secret internal stack trace")),
        },
        {
          name: "flaky.big",
          description: "Returns huge text",
          handler: () => Effect.succeed({ content: "x".repeat(10_000) }),
        },
      ],
    }
    const guarded = guardPart(badPart, {
      partId: "part_flaky",
      maxOutputBytes: 128,
      quarantineThreshold: 3,
      onQuarantine: () =>
        Effect.sync(() => {
          quarantined += 1
        }),
    })
    const ctx = { at: { beat: 1, day: "2026-12-19", wall: AT } }
    const big = await Effect.runPromise(guarded.tools[1]!.handler({}, ctx))
    expect(Buffer.byteLength(big.content, "utf8")).toBeLessThanOrEqual(128)

    const f1 = await Effect.runPromise(guarded.tools[0]!.handler({}, ctx))
    expect(f1.isError).toBe(true)
    expect(f1.content).toBe("This item stopped responding.")
    expect(f1.content).not.toContain("secret internal")

    await Effect.runPromise(guarded.tools[0]!.handler({}, ctx))
    const f3 = await Effect.runPromise(guarded.tools[0]!.handler({}, ctx))
    expect(f3.content).toBe("flaky stopped working and was disconnected.")
    expect(quarantined).toBe(1)
  })
})

describe("parts: the runtime guard", () => {
  test("a sense that keeps failing is detached after the threshold", async () => {
    let quarantined = 0
    let attempts = 0
    const badSense: SensePart = {
      kind: "sense",
      name: "flaky sense",
      start: () => {
        attempts += 1
        return Effect.die(new Error("boom"))
      },
    }
    const guarded = guardPart(badSense, {
      partId: "part_sense",
      quarantineThreshold: 3,
      retryDelayMs: 1,
      onQuarantine: () =>
        Effect.sync(() => {
          quarantined += 1
        }),
    })
    await Effect.runPromise(Effect.scoped(guarded.start(() => Effect.void)))
    expect(attempts).toBe(3)
    expect(quarantined).toBe(1)
  })

  test("a prompt section that keeps throwing is detached after the threshold", async () => {
    let quarantined = 0
    const badSection: PromptSectionPart = {
      kind: "prompt-section",
      name: "broken section",
      key: "broken",
      order: 1,
      render: () => {
        throw new Error("boom")
      },
    }
    const guarded = guardPart(badSection, {
      partId: "part_section",
      quarantineThreshold: 2,
      onQuarantine: () =>
        Effect.sync(() => {
          quarantined += 1
        }),
    })
    const state = {
      moment: { worldBeat: 1, localBeat: 1, day: "2026-12-20", wall: AT },
      drives: {},
      inbox: [],
    }
    expect(guarded.render(state)).toBe("")
    expect(guarded.render(state)).toBe("")
    await Bun.sleep(10)
    expect(quarantined).toBe(1)
    expect(guarded.render(state)).toBe("")
  })
})

describe("parts: the AST sandbox", () => {
  test("every adversarial vector is refused for the right reason", () => {
    for (const vector of ADVERSARIAL_PART_SOURCES) {
      const check = checkPartSource(vector.source)
      expect(`${vector.name}: ${check.ok ? "accepted" : "refused"}`).toBe(`${vector.name}: refused`)
      expect(`${vector.name}: ${check.reason}`).toContain(vector.reason)
    }
  })

  test("member access to the prototype machinery is refused, computed or not", () => {
    for (const source of [
      `export const x = ({}).constructor`,
      `export const x = ({} as Record<string, unknown>)["constructor"]`,
      'export const x = ({} as Record<string, unknown>)[`constructor`]',
      `export const x = ({}).__proto__`,
      `export const x = ({} as Record<string, unknown>)["__proto__"]`,
      `export const x = ({}).prototype`,
    ]) {
      expect(checkPartSource(source).ok).toBe(false)
    }
  })

  test("new is refused in any form", () => {
    expect(checkPartSource(`export const d = new Date()`).ok).toBe(false)
    expect(checkPartSource(`export const m = new Map()`).ok).toBe(false)
  })

  test("valid parts of every kind pass, and the corpus keeps covering every kind", () => {
    for (const fixture of VALID_PART_CORPUS) {
      const check = checkPartSource(fixture.source)
      expect(`${fixture.name}: ${check.ok ? "accepted" : check.reason}`).toBe(`${fixture.name}: accepted`)
    }
    const kinds = [...new Set(VALID_PART_CORPUS.map((fixture) => fixture.kind))].sort()
    expect(kinds).toEqual(["actuator", "prompt-section", "sense"])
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
      host: inProcessHost({ importModule: async () => senseModule }),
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
      host: inProcessHost({
        importModule: async () => {
          imported += 1
          return senseModule
        },
      }),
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
      host: inProcessHost({ importModule: async () => ({ part: { tools: [] } }) }),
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
      host: inProcessHost({ importModule: async () => senseModule }),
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
      host: inProcessHost({ importModule: async () => senseModule }),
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
      host: inProcessHost({ importModule: async () => senseModule }),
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

  test("inventory is scanned by pattern: only directories carrying a part.json are listed", () => {
    const root = scratch()
    for (const id of ["part_b", "part_a"]) {
      mkdirSync(join(root, id), { recursive: true })
      writeFileSync(join(root, id, "part.json"), JSON.stringify({ id, name: id, kind: "sense" }))
    }
    mkdirSync(join(root, "not_a_part"))
    writeFileSync(join(root, "stray.txt"), "x")

    expect(filePartSource(root).list().map((entry) => entry.id)).toEqual(["part_a", "part_b"])
  })

  test("a manifest's source hash is checked against the delivered source", () => {
    const root = scratch()
    const partDir = join(root, "part_eye")
    mkdirSync(partDir, { recursive: true })
    const source = `export const part = { start: () => {} }`
    writeFileSync(join(partDir, "main.ts"), source)
    const manifest = (hash: string): string =>
      JSON.stringify({ id: "part_eye", name: "eye", kind: "sense", main: "main.ts", source_hash: hash })

    writeFileSync(join(partDir, "part.json"), manifest(sourceHash(source)))
    expect(filePartSource(root).read("part_eye")?.source).toBe(source)

    // A hash that does not match the source is a manifest that cannot be trusted.
    writeFileSync(join(partDir, "part.json"), manifest("0".repeat(64)))
    expect(filePartSource(root).read("part_eye")).toBeNull()
  })

  test("the source hash is sha256 hex", () => {
    expect(sourceHash("hello")).toBe("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824")
    expect(sourceHash("a")).not.toBe(sourceHash("b"))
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

  test("a delivered part importing dark/parts loads cleanly via the runtime Bun.plugin SDK", async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-parts-sdk-"))
    dirs.push(root)
    const partDir = join(root, "part_sdk_demo")
    mkdirSync(partDir, { recursive: true })
    const source = `
import { definePromptSection } from "dark/parts"
export default definePromptSection({
  name: "sdk_demo",
  key: "sdk-demo",
  order: 5,
  render: () => "Loaded via dark/parts SDK",
})
`
    writeFileSync(join(partDir, "index.ts"), source)
    writeFileSync(
      join(partDir, "part.json"),
      JSON.stringify({
        id: "part_sdk_demo",
        name: "sdk_demo",
        kind: "prompt-section",
        source_hash: sourceHash(source),
      }),
    )

    const attached: string[] = []
    const loader = makePartLoader({
      source: filePartSource(root),
      registry: inMemoryParts(),
      host: inProcessHost(),
      hooks: {
        load: (loaded) =>
          Effect.sync(() => {
            attached.push(
              loaded.part.kind === "prompt-section"
                ? loaded.part.render({
                    moment: { worldBeat: 1, localBeat: 1, day: "2026-12-20", wall: AT },
                    drives: {},
                    inbox: [],
                  })
                : "",
            )
          }),
        unload: () => Effect.void,
      },
    })

    const result = await Effect.runPromise(loader.activate("part_sdk_demo", AT))
    expect(result.ok).toBe(true)
    expect(attached).toEqual(["Loaded via dark/parts SDK"])
  })
})
