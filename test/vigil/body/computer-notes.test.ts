import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { ToolContext, ToolResult } from "../../../src/vigil/body/computer/app"
import { MAX_NOTE_CHARS, MAX_TOTAL_CHARS, makeNotesApp } from "../../../src/vigil/body/computer/apps/notes"

const context: ToolContext = { at: { beat: 1, day: "2026-12-19", wall: "2026-12-19T12:00:00.000Z" } }

const call = async (app: ReturnType<typeof makeNotesApp>, name: string, input: unknown): Promise<ToolResult> => {
  const tool = app.tools.find((entry) => entry.name === name)
  if (tool === undefined) throw new Error(`${name} is missing`)
  return Effect.runPromise(tool.handler(input, context))
}

describe("notes: what I keep for later", () => {
  test("I write a note and read it back", async () => {
    const notes = makeNotesApp()
    expect((await call(notes, "notes.write", { title: "lamp", text: "the lamp hums" })).isError).toBeUndefined()

    const read = await call(notes, "notes.read", { title: "lamp" })
    expect(read.content).toContain("the lamp hums")
  })

  test("append adds to a note without losing what was there", async () => {
    const notes = makeNotesApp()
    await call(notes, "notes.write", { title: "day", text: "morning" })
    await call(notes, "notes.append", { title: "day", text: " and evening" })

    expect((await call(notes, "notes.read", { title: "day" })).content).toContain("morning and evening")
  })

  test("list shows every note I keep", async () => {
    const notes = makeNotesApp()
    await call(notes, "notes.write", { title: "a", text: "one" })
    await call(notes, "notes.write", { title: "b", text: "two" })

    const list = await call(notes, "notes.list", {})
    expect(list.content).toContain("a")
    expect(list.content).toContain("b")
  })

  test("reading a note that does not exist is refused plainly", async () => {
    const result = await call(makeNotesApp(), "notes.read", { title: "nothing" })
    expect(result.isError).toBe(true)
    expect(result.content).toContain("nothing")
  })

  test("one note cannot grow past its size, and all notes past their volume", async () => {
    const notes = makeNotesApp()
    const tooBig = await call(notes, "notes.write", { title: "big", text: "x".repeat(MAX_NOTE_CHARS + 1) })
    expect(tooBig.isError).toBe(true)

    let written = 0
    let refused = false
    while (written <= MAX_TOTAL_CHARS && !refused) {
      const result = await call(notes, "notes.write", { title: `n${written}`, text: "y".repeat(MAX_NOTE_CHARS) })
      refused = result.isError === true
      written += MAX_NOTE_CHARS
    }
    expect(refused).toBe(true)
  })

  test("a missing title or text is refused, not guessed", async () => {
    const notes = makeNotesApp()
    expect((await call(notes, "notes.write", { text: "no title" })).isError).toBe(true)
    expect((await call(notes, "notes.write", { title: "empty" })).isError).toBe(true)
  })

  test("help explains every note tool", async () => {
    const help = await call(makeNotesApp(), "notes.help", {})
    expect(help.content).toContain("notes.write")
    expect(help.content).toContain("notes.read")
    expect(help.content).toContain("notes.append")
    expect(help.content).toContain("notes.list")
  })
})
