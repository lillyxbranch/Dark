import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  PART_MAX_OUTPUT_BYTES,
  PART_MAX_STATE_BYTES,
  createBoundedStore,
  type DeliveredPart,
} from "../../../src/vigil/body/parts/loader"
import type { PartHost } from "../../../src/vigil/body/parts/host"
import { boundHostReply } from "../../../src/vigil/body/parts/host-worker"
import { HOST_METHODS } from "../../../src/vigil/body/parts/host-protocol"
import { processTreeRss } from "../../../src/vigil/body/parts/heap-watchdog"
import {
  SANDBOX_DEFAULTS,
  makeSandboxHost,
  type PartHostLog,
  type SandboxHostLimits,
} from "../../../src/vigil/body/parts/sandbox-host"
import { createBoundedStore as partStore } from "../../../src/vigil/body/parts/sdk"
import { VALID_PART_CORPUS } from "./parts-corpus"

const hasBwrap = Bun.which("bwrap") !== null
const dirs: string[] = []
const hosts: PartHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await Effect.runPromise(host.close)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), "dark-parts-memory-"))
  dirs.push(root)
  return root
}

const inventory = (): string => {
  const dir = join(scratch(), "inventory")
  mkdirSync(dir, { recursive: true })
  return dir
}

const delivered = (inventoryDir: string, partId: string, kind: string, source: string): DeliveredPart => ({
  manifest: { id: partId, name: partId, kind },
  modulePath: join(inventoryDir, partId, "index.ts"),
  source,
})

interface HostOptions {
  readonly inventoryDir: string
  readonly logs?: PartHostLog[]
  readonly onQuarantine?: (partId: string, reason: string) => void
  readonly limits?: SandboxHostLimits
  readonly callTimeoutMs?: number
}

const sandboxHost = async (options: HostOptions): Promise<PartHost> => {
  const host = await Effect.runPromise(
    makeSandboxHost({
      inventoryDir: options.inventoryDir,
      callTimeoutMs: options.callTimeoutMs ?? 2_000,
      loadTimeoutMs: 5_000,
      renderTimeoutMs: 1_000,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.onQuarantine === undefined ? {} : { onQuarantine: options.onQuarantine }),
      onLog: (event) => options.logs?.push(event),
    }),
  )
  hosts.push(host)
  return host
}

const AT_TIME = { beat: 1, worldBeat: 1, day: "2026-12-20", wall: "2026-12-20T12:00:00.000Z" }

const callTool = (
  part: { tools: readonly { handler: (input: unknown, context: { at: typeof AT_TIME }) => Effect.Effect<{ content: string; isError?: boolean }> }[] },
  index = 0,
  input: unknown = {},
) => Effect.runPromise(part.tools[index]!.handler(input, { at: AT_TIME }))

const until = async (condition: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

const lastSpawnedPid = (logs: readonly PartHostLog[]): number =>
  logs.filter((event) => event.event === "host.spawned").at(-1)?.detail?.pid as number

/** An actuator every test can lean on while another part misbehaves. */
const steadySource = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "steady",
  tools: [{ name: "steady.echo", description: "Echo.", handler: () => Effect.succeed({ content: "steady" }) }],
}
`

/**
 * W18: the host is the memory boundary. A part allocating in a loop is
 * killed at the limit and quarantined, the host comes back to its baseline,
 * and an oversized output is truncated inside the host before it is framed.
 */
describe("parts: the host bounds memory", () => {
  test.skipIf(!hasBwrap)(
    "a part allocating in a loop is killed at the limit and quarantined, and the host returns to its baseline",
    async () => {
      const dir = inventory()
      const logs: PartHostLog[] = []
      const quarantined: { partId: string; reason: string }[] = []
      const host = await sandboxHost({
        inventoryDir: dir,
        logs,
        onQuarantine: (partId, reason) => quarantined.push({ partId, reason }),
        limits: { heapBytes: 192 * 1024 * 1024 },
        callTimeoutMs: 60_000,
      })

      const steady = await Effect.runPromise(host.load(delivered(dir, "part_steady", "actuator", steadySource)))
      expect(steady.ok ? "loaded" : steady.reason).toBe("loaded")
      if (!steady.ok) return

      const hogSource = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "hog",
  tools: [{
    name: "hog.eat",
    description: "Allocates until the host stops it.",
    handler: () => Effect.sync(() => {
      const hoard: string[] = []
      let step = 0
      while (step >= 0) {
        hoard.push("x".repeat(1024 * 1024))
        step += 1
      }
      return { content: "never" }
    }),
  }],
}
`
      const hog = await Effect.runPromise(host.load(delivered(dir, "part_hog", "actuator", hogSource)))
      expect(hog.ok).toBe(true)
      if (!hog.ok) return

      const baselinePid = lastSpawnedPid(logs)
      const baselineRss = processTreeRss(baselinePid)
      expect(baselineRss).toBeGreaterThan(0)

      // The call never returns on its own: the host's limit ends it.
      const refusal = await callTool(hog.part as never)
      expect(refusal.isError).toBe(true)

      await until(() => quarantined.some((entry) => entry.partId === "part_hog"), "the hog's quarantine")
      await until(() => lastSpawnedPid(logs) !== baselinePid, "a fresh host")
      // The heap watchdog, not an allocation error, is what stopped it.
      expect(logs.some((event) => event.event === "host.memory.exceeded")).toBe(true)

      // The hog's process tree is gone, and the fresh host sits at baseline.
      expect(processTreeRss(baselinePid)).toBe(0)
      const restartedRss = processTreeRss(lastSpawnedPid(logs))
      expect(restartedRss).toBeGreaterThan(0)
      expect(restartedRss).toBeLessThan(baselineRss + 32 * 1024 * 1024)

      // The room keeps ticking: the other part still answers.
      expect((await callTool(steady.part as never)).content).toBe("steady")
    },
    { timeout: 60_000 },
  )

  test.skipIf(!hasBwrap)(
    "the host's open-file limit stops a part from hoarding descriptors",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir, limits: { openFiles: 128 } })
      const source = `
import { Effect } from "effect"
import { openSync } from "node:fs"
export const part = {
  kind: "actuator",
  name: "opener",
  tools: [{
    name: "opener.open",
    description: "Open descriptors until the host says no.",
    handler: () => Effect.sync(() => {
      const opened: number[] = []
      try {
        for (let index = 0; index < 1_000; index += 1) opened.push(openSync("/dev/null", "r"))
        return { content: "opened " + opened.length }
      } catch (cause: any) {
        return { content: "failed after " + opened.length + ": " + (cause?.code ?? cause?.message) }
      }
    }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_opener", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      const result = await callTool(outcome.part as never)
      expect(result.content).toStartWith("failed after")
      expect(result.content).toContain("EMFILE")
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "the valid-part corpus fits the shipped limits without a false kill",
    async () => {
      const dir = inventory()
      const logs: PartHostLog[] = []
      const host = await sandboxHost({ inventoryDir: dir, logs })
      const loaded: { fixture: (typeof VALID_PART_CORPUS)[number]; part: never }[] = []
      for (const fixture of VALID_PART_CORPUS) {
        const outcome = await Effect.runPromise(
          host.load(delivered(dir, `part_${loaded.length}`, fixture.kind, fixture.source)),
        )
        expect(`${fixture.name}: ${outcome.ok ? "loaded" : outcome.reason}`).toBe(`${fixture.name}: loaded`)
        if (outcome.ok) loaded.push({ fixture, part: outcome.part as never })
      }

      // The actuator works and the section renders, still inside the limit.
      const actuator = loaded.find((entry) => entry.fixture.kind === "actuator")
      expect(actuator).toBeDefined()
      if (actuator !== undefined) {
        const result = await callTool(actuator.part, 0, { input: "the room breathes twice" })
        expect(result.content).toContain("distinct words")
      }
      expect(processTreeRss(lastSpawnedPid(logs))).toBeLessThan(SANDBOX_DEFAULTS.heapBytes)
    },
    { timeout: 30_000 },
  )

  test("an oversized output is truncated before it is serialized onto the wire", () => {
    // One byte over a megabyte of multibyte text: the frame must not carry it.
    const huge = "é".repeat(PART_MAX_OUTPUT_BYTES * 256)

    const tool = boundHostReply(HOST_METHODS.toolCall, { content: huge, isError: false }) as {
      content: string
      isError?: boolean
    }
    expect(Buffer.byteLength(tool.content, "utf8")).toBeLessThanOrEqual(PART_MAX_OUTPUT_BYTES)
    expect(tool.isError).toBeUndefined()

    const section = boundHostReply(HOST_METHODS.sectionRender, { text: huge }) as { text: string }
    expect(Buffer.byteLength(section.text, "utf8")).toBeLessThanOrEqual(PART_MAX_OUTPUT_BYTES)

    // Everything else is the host's own small bookkeeping and passes untouched.
    expect(boundHostReply(HOST_METHODS.ping, { pong: true })).toEqual({ pong: true })
  })

  test.skipIf(!hasBwrap)(
    "a tool's oversized output arrives truncated",
    async () => {
      const dir = inventory()
      const host = await sandboxHost({ inventoryDir: dir })
      const source = `
import { Effect } from "effect"
export const part = {
  kind: "actuator",
  name: "gusher",
  tools: [{
    name: "gusher.speak",
    description: "Speak far too much.",
    handler: () => Effect.succeed({ content: "y".repeat(2 * 1024 * 1024) }),
  }],
}
`
      const outcome = await Effect.runPromise(host.load(delivered(dir, "part_gusher", "actuator", source)))
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) return
      const result = await callTool(outcome.part as never)
      expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(PART_MAX_OUTPUT_BYTES)
    },
    { timeout: 30_000 },
  )
})
describe("parts: the bounded store", () => {
  test("the quota counts keys and values, replaces without double counting, and frees on delete", () => {
    const store = createBoundedStore(34)
    expect(store.bytes()).toBe(0)

    // What is kept is the JSON text: key "a" (1) + `"1234567890"` (12) = 13.
    expect(store.set("a", "1234567890")).toBe(true)
    expect(store.bytes()).toBe(13)

    // Replacing swaps the value only: 1 + `"12345"` (7) = 8.
    expect(store.set("a", "12345")).toBe(true)
    expect(store.bytes()).toBe(8)

    // A new key adds its own name and value: 8 + 1 + `"xxx…"` (32) = 41.
    expect(store.set("b", "x".repeat(30))).toBe(false)
    expect(store.bytes()).toBe(8)
    expect(store.get("b")).toBeUndefined()

    store.delete("a")
    expect(store.bytes()).toBe(0)
    expect(store.set("b", "x".repeat(30))).toBe(true)
    expect(store.bytes()).toBe(33)
  })

  test("ten thousand writes stay O(1): a write never rescans what the store holds", () => {
    const store = createBoundedStore(1024 * 1024)
    for (let index = 0; index < 10_000; index += 1) {
      expect(store.set(`key-${index}`, index)).toBe(true)
    }

    // With a rescanning store each of these writes walks all ten thousand
    // entries; with an incremental total it is a constant amount of work.
    const started = performance.now()
    for (let index = 0; index < 10_000; index += 1) {
      expect(store.set(`key-${index}`, index + 1)).toBe(true)
    }
    const elapsedMs = performance.now() - started

    expect(store.bytes()).toBeGreaterThan(0)
    expect(elapsedMs).toBeLessThan(1_000)
  })

  test("a part cannot opt out of the state quota: the sdk never gives it a larger store", () => {
    const store = partStore(Number.POSITIVE_INFINITY)
    let accepted = 0
    for (let index = 0; index < 1_000; index += 1) {
      if (!store.set(`key-${index}`, "x".repeat(1024))) break
      accepted += 1
    }
    expect(accepted).toBeGreaterThan(0)
    expect(store.bytes()).toBeLessThanOrEqual(PART_MAX_STATE_BYTES)
  })
})
