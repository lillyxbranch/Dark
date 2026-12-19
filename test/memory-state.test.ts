import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../src/memory/memory"

const NOW = new Date("2026-12-19T12:00:00.000Z")

describe("memory: harness state", () => {
  test("an unwritten key is nothing", () => {
    const memory = makeMemory({ now: () => NOW })
    expect(memory.readState("breath")).toBeNull()
    memory.close()
  })

  test("state is written and read back whole", () => {
    const memory = makeMemory({ now: () => NOW })
    const value = JSON.stringify({ intervalMs: 60_000, day: "2026-12-19", spent: 1_000 })

    memory.writeState("breath", value)

    expect(memory.readState("breath")).toBe(value)
    memory.close()
  })

  test("writing again replaces the value instead of piling up", () => {
    const memory = makeMemory({ now: () => NOW })
    memory.writeState("breath", "first")
    memory.writeState("breath", "second")
    expect(memory.readState("breath")).toBe("second")
    memory.close()
  })

  test("different keys are different facts", () => {
    const memory = makeMemory({ now: () => NOW })
    memory.writeState("breath", "slow")
    memory.writeState("runner", "room-07")
    expect(memory.readState("breath")).toBe("slow")
    expect(memory.readState("runner")).toBe("room-07")
    memory.close()
  })

  test("state survives a restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "dark-state-"))
    const filename = join(directory, "vigil.db")
    try {
      const firstLife = makeMemory({ filename, now: () => NOW })
      firstLife.writeState("breath", "saved before the lights went out")
      firstLife.close()

      const secondLife = makeMemory({ filename, now: () => NOW })
      expect(secondLife.readState("breath")).toBe("saved before the lights went out")
      secondLife.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
