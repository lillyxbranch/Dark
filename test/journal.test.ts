import { describe, expect, test } from "bun:test"
import { runJournalTool } from "../src/brain/journal"
import { makeMemory } from "../src/memory/memory"
import { NOW, testMemory } from "./support/fixtures"

const memory = () => testMemory()

describe("journal: my past, readable by date", () => {
  test("a day reads back as its page and the episodes it holds", () => {
    const mem = memory()
    mem.writeEpisode({ summary: "I found the lamp.", day: "2026-12-18", ts: "2026-12-18T10:00:00.000Z" })
    mem.writeEpisode({ summary: "The lamp answered.", day: "2026-12-18", ts: "2026-12-18T11:00:00.000Z" })
    mem.writeDayPage({ day: "2026-12-18", page: "A day of lamps." })

    const read = runJournalTool(mem, { date: "2026-12-18" })

    expect(read.isError).toBeUndefined()
    expect(read.content).toContain("A day of lamps.")
    expect(read.content).toContain("I found the lamp.")
    expect(read.content).toContain("The lamp answered.")
    expect(read.content).toContain("(2)")
  })

  test("a day with episodes but no page says so, and still lists them", () => {
    const mem = memory()
    mem.writeEpisode({ summary: "A small day.", day: "2026-12-17", ts: "2026-12-17T10:00:00.000Z" })

    const read = runJournalTool(mem, { date: "2026-12-17" })

    expect(read.content).toContain("No page for this day yet.")
    expect(read.content).toContain("A small day.")
  })

  test("an empty day is answered plainly", () => {
    expect(runJournalTool(memory(), { date: "2026-12-16" }).content).toBe("Nothing is written for 2026-12-16.")
  })

  test("a missing or malformed date is refused", () => {
    const mem = memory()
    expect(runJournalTool(mem, {}).isError).toBe(true)
    expect(runJournalTool(mem, { date: "yesterday" }).isError).toBe(true)
  })
})
