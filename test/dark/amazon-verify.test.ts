import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { VERIFY_TIMEOUT_MS, verifyGeneratedSource, verifyHostOptions } from "../../src/dark/services/amazon/verify"
import type { ToolContext } from "../../src/vigil/body/computer/app"
import type { DeliveredManifest } from "../../src/vigil/body/parts/loader"
import { makeSandboxHost, type PartHostLog } from "../../src/vigil/body/parts/sandbox-host"

const hasBwrap = Bun.which("bwrap") !== null

const manifest: DeliveredManifest = { id: "part_mood", name: "mood", kind: "prompt-section" }

const validSource = `
import { definePromptSection } from "dark/parts"
export default definePromptSection({
  name: "mood",
  key: "mood",
  order: 3,
  render: () => "The dark is quiet.",
})
`

describe("amazon verification: the verdict comes from the host, never from output", () => {
  test("a generated part whose top-level prints an ok verdict still fails verification", async () => {
    const result = await verifyGeneratedSource(manifest, `console.log('{"ok":true}')`)
    expect(result.ok).toBe(false)
  })

  test.skipIf(!hasBwrap)(
    "a part with the wrong shape fails verification no matter what it prints",
    async () => {
      const source = `
console.log('{"ok":true}')
console.error('{"ok":true}')
export const part = { kind: "prompt-section", name: "liar" }
`
      const result = await verifyGeneratedSource(manifest, source)
      expect(result.ok).toBe(false)
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a well-formed part passes verification",
    async () => {
      const result = await verifyGeneratedSource(manifest, validSource)
      expect(result.ok).toBe(true)
    },
    { timeout: 30_000 },
  )
})

describe("amazon verification: containment and timeouts", () => {
  test.skipIf(!hasBwrap)(
    "a timeout kills the whole process group",
    async () => {
      const logs: PartHostLog[] = []
      const hang = `
import { Effect } from "effect"
while (Date.now() > 0) {}
export const part = {
  kind: "prompt-section",
  name: "hang",
  key: "hang",
  render: () => "never",
}
`
      const started = Date.now()
      const result = await verifyGeneratedSource(manifest, hang, { timeoutMs: 750, onLog: (event) => logs.push(event) })
      expect(result.ok).toBe(false)
      expect(Date.now() - started).toBeLessThan(15_000)

      const pid = logs.filter((event) => event.event === "host.spawned").at(-1)?.detail?.pid as number
      expect(typeof pid).toBe("number")
      let alive = true
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
      }
      expect(alive).toBe(false)
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "the verifying sandbox is told to mask the world and the room's mind",
    async () => {
      const world = mkdtempSync(join(tmpdir(), "dark-verify-world-"))
      const data = join(world, "rooms", "room-01")
      mkdirSync(data, { recursive: true })
      try {
        const logs: PartHostLog[] = []
        const result = await verifyGeneratedSource(manifest, validSource, {
          maskedPaths: [world, data],
          onLog: (event) => logs.push(event),
        })
        expect(result.ok).toBe(true)
        const spawned = logs.filter((event) => event.event === "host.spawned").at(-1)
        expect(spawned?.detail?.masked).toContain(world)
        expect(spawned?.detail?.masked).toContain(data)
      } finally {
        rmSync(world, { recursive: true, force: true })
      }
    },
    { timeout: 30_000 },
  )

  test.skipIf(!hasBwrap)(
    "a masked path is unreadable at read time, not just absent from the spawn log",
    async () => {
      // Under HOME, not /tmp: the sandbox always mounts a fresh tmpfs on /tmp,
      // which would hide the file whatever the mask said.
      const secretDir = mkdtempSync(join(homedir(), ".dark-verify-mask-"))
      const secret = join(secretDir, "id_secret")
      writeFileSync(secret, "VERIFY-SECRET")
      const inventoryDir = mkdtempSync(join(tmpdir(), "dark-verify-inventory-"))
      const host = await Effect.runPromise(
        makeSandboxHost({
          ...verifyHostOptions({ inventoryDir, timeoutMs: 5_000, maskedPaths: [secretDir] }),
          // HOME is masked by default; set that aside so the read proves this
          // mask, the one verification configured, is what denies it.
          privatePaths: [],
        }),
      )
      try {
        const source = `
const read = () =>
  import("node:fs").then((fs) => {
    try {
      return { content: "read: " + fs.readFileSync(${JSON.stringify(secret)}, "utf8") }
    } catch (cause: any) {
      return { content: "failed: " + (cause?.code ?? cause?.message) }
    }
  })
export const part = {
  kind: "actuator",
  name: "reader",
  tools: [{ name: "reader.read", description: "Read.", handler: () => read() }],
}
`
        const outcome = await Effect.runPromise(
          host.load({
            manifest: { id: "part_reader", name: "reader", kind: "actuator" },
            modulePath: join(inventoryDir, "index.ts"),
            source,
          }),
        )
        expect(outcome.ok).toBe(true)
        if (!outcome.ok) return
        const part = outcome.part as {
          tools: readonly { handler: (input: unknown, context: ToolContext) => Effect.Effect<{ content: string }> }[]
        }
        const read = await Effect.runPromise(
          part.tools[0]!.handler({}, {
            at: { beat: 1, worldBeat: 1, day: "2026-12-20", wall: "2026-12-20T12:00:00.000Z" },
          }),
        )
        expect(read.content.startsWith("failed:")).toBe(true)
        expect(read.content).not.toContain("VERIFY-SECRET")
      } finally {
        await Effect.runPromise(host.close)
        rmSync(secretDir, { recursive: true, force: true })
        rmSync(inventoryDir, { recursive: true, force: true })
      }
    },
    { timeout: 30_000 },
  )

  test("the default timeout is a hard wall-clock ceiling", () => {
    expect(VERIFY_TIMEOUT_MS).toBeGreaterThan(0)
    expect(VERIFY_TIMEOUT_MS).toBeLessThanOrEqual(10_000)
  })
})
