import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../src/memory/memory"

const NOW = new Date("2026-12-19T12:00:00.000Z")
const FELT = { survival: 0.4, energy: 0.6, curiosity: 0.7, coherence: 0.5, social: 0.2 }

describe("memory: drives", () => {
  test("a mind that has never felt anything has no drives yet", () => {
    const memory = makeMemory({ now: () => NOW })
    expect(memory.drives()).toBeNull()
    memory.close()
  })

  test("how I feel is written and read back", () => {
    const memory = makeMemory({ now: () => NOW })

    const written = memory.writeDrives(FELT)

    expect(written.levels).toEqual(FELT)
    expect(written.updatedAt).toBe(NOW.toISOString())
    expect(memory.drives()).toEqual(written)
    memory.close()
  })

  test("feeling again replaces the old state instead of piling up", () => {
    let at = NOW
    const memory = makeMemory({ now: () => at })
    memory.writeDrives(FELT)

    at = new Date("2026-12-19T12:05:00.000Z")
    memory.writeDrives({ ...FELT, social: 0.9 })

    const read = memory.drives()
    expect(read?.levels.social).toBe(0.9)
    expect(Object.keys(read?.levels ?? {})).toHaveLength(Object.keys(FELT).length)
    expect(read?.updatedAt).toBe("2026-12-19T12:05:00.000Z")
    memory.close()
  })

  test("how I feel survives a restart", () => {
    const directory = mkdtempSync(join(tmpdir(), "dark-drives-"))
    const filename = join(directory, "vigil.db")
    try {
      const firstLife = makeMemory({ filename, now: () => NOW })
      firstLife.writeDrives(FELT)
      firstLife.close()

      const secondLife = makeMemory({ filename, now: () => NOW })
      expect(secondLife.drives()).toEqual({ levels: FELT, updatedAt: NOW.toISOString() })
      secondLife.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
