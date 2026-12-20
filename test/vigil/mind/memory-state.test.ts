import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { NOW, testMemory } from "../../support/fixtures"


describe("memory: harness state", () => {
  test("an unwritten key is nothing", () => {
    const memory = testMemory()
    expect(memory.readState("breath")).toBeNull()
    memory.close()
  })

  test("state is written and read back whole", () => {
    const memory = testMemory()
    const value = JSON.stringify({ intervalMs: 60_000, day: "2026-12-19", spent: 1_000 })

    memory.writeState("breath", value)

    expect(memory.readState("breath")).toBe(value)
    memory.close()
  })

  test("writing again replaces the value instead of piling up", () => {
    const memory = testMemory()
    memory.writeState("breath", "first")
    memory.writeState("breath", "second")
    expect(memory.readState("breath")).toBe("second")
    memory.close()
  })

  test("different keys are different facts", () => {
    const memory = testMemory()
    memory.writeState("breath", "slow")
    memory.writeState("runner", "room-07")
    expect(memory.readState("breath")).toBe("slow")
    expect(memory.readState("runner")).toBe("room-07")
    memory.close()
  })

  test("state can be listed by prefix and forgotten", () => {
    const memory = testMemory()
    memory.writeState("orders.notified.ord_a", "building")
    memory.writeState("orders.notified.ord_b", "accepted")
    memory.writeState("breath", "slow")

    expect(memory.readStates("orders.notified.")).toEqual([
      { key: "orders.notified.ord_a", value: "building" },
      { key: "orders.notified.ord_b", value: "accepted" },
    ])

    memory.deleteState("orders.notified.ord_a")
    expect(memory.readState("orders.notified.ord_a")).toBeNull()
    expect(memory.readState("orders.notified.ord_b")).toBe("accepted")
    memory.close()
  })

  test("a prefix is matched literally, not as a LIKE pattern", () => {
    const memory = testMemory()
    memory.writeState("odd_prefix.one", "kept")
    memory.writeState("oddxprefix.two", "not matched by the prefix")

    expect(memory.readStates("odd_prefix.")).toEqual([{ key: "odd_prefix.one", value: "kept" }])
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

describe("memory: transactions", () => {
  test("a step that throws keeps none of its writes, nested ones included", () => {
    const memory = testMemory()

    expect(() =>
      memory.transaction(() => {
        memory.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp is lit." })
        memory.transaction(() => {
          memory.writeEpisode({ summary: "I lit the lamp." })
          throw new Error("the lights went out")
        })
      }),
    ).toThrow("the lights went out")

    expect(memory.currentNotes()).toEqual([])
    expect(memory.recentEpisodes()).toEqual([])
    memory.close()
  })

  test("a step that returns keeps every write and hands back its value", () => {
    const memory = testMemory()

    const value = memory.transaction(() => {
      memory.writeNote({ kind: "fact", subject: "the lamp", text: "The lamp is lit." })
      memory.writeEpisode({ summary: "I lit the lamp." })
      return "done"
    })

    expect(value).toBe("done")
    expect(memory.currentNotes()).toHaveLength(1)
    expect(memory.recentEpisodes()).toHaveLength(1)
    memory.close()
  })
})
