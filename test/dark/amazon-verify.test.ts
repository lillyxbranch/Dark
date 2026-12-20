import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { VERIFY_TIMEOUT_MS, verifyGeneratedSource } from "../../src/dark/services/amazon/verify"
import type { DeliveredManifest } from "../../src/vigil/body/parts/loader"
import type { PartHostLog } from "../../src/vigil/body/parts/sandbox-host"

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
      try {
        const logs: PartHostLog[] = []
        const result = await verifyGeneratedSource(manifest, validSource, {
          maskedPaths: [world],
          onLog: (event) => logs.push(event),
        })
        expect(result.ok).toBe(true)
        const spawned = logs.filter((event) => event.event === "host.spawned").at(-1)
        expect(spawned?.detail?.masked).toContain(world)
      } finally {
        rmSync(world, { recursive: true, force: true })
      }
    },
    { timeout: 30_000 },
  )

  test("the default timeout is a hard wall-clock ceiling", () => {
    expect(VERIFY_TIMEOUT_MS).toBeGreaterThan(0)
    expect(VERIFY_TIMEOUT_MS).toBeLessThanOrEqual(10_000)
  })
})
