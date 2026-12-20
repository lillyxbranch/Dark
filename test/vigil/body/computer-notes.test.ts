import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { ToolContext, ToolResult } from "../../../src/vigil/body/computer/app"
import {
  MAX_NOTE_CHARS,
  MAX_NOTES,
  MAX_TITLE_CHARS,
  MAX_TOTAL_CHARS,
  NOTES_PAGE_SIZE,
  inMemoryNotes,
  makeNotesApp,
} from "../../../src/vigil/body/computer/apps/notes"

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
    await call(notes, "notes.append", { title: "day", text: "evening" })

    expect((await call(notes, "notes.read", { title: "day" })).content).toBe("morning\nevening")
  })

  test("append starts the added text on its own line", async () => {
    const notes = makeNotesApp()
    await call(notes, "notes.write", { title: "line", text: "first" })
    await call(notes, "notes.append", { title: "line", text: "second" })

    expect((await call(notes, "notes.read", { title: "line" })).content).toBe("first\nsecond")
  })

  test("append does not double-space text that already starts on a new line", async () => {
    const notes = makeNotesApp()
    await call(notes, "notes.write", { title: "line", text: "first" })
    await call(notes, "notes.append", { title: "line", text: "\nsecond" })

    expect((await call(notes, "notes.read", { title: "line" })).content).toBe("first\nsecond")
  })

  test("append does not add a line when the note already ends on one", async () => {
    const notes = makeNotesApp()
    await call(notes, "notes.write", { title: "line", text: "first\n" })
    await call(notes, "notes.append", { title: "line", text: "second" })

    expect((await call(notes, "notes.read", { title: "line" })).content).toBe("first\nsecond")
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

describe("notes: bounded and listable", () => {
  const write = (notes: ReturnType<typeof makeNotesApp>, title: string, text = "kept") =>
    call(notes, "notes.write", { title, text })

  test("a title past its length is refused whole, not cut down", async () => {
    const notes = makeNotesApp()
    const long = "t".repeat(1_000)
    const result = await write(notes, long)

    expect(result.isError).toBe(true)
    expect(result.content).toContain(String(MAX_TITLE_CHARS))
    expect((await call(notes, "notes.read", { title: long })).isError).toBe(true)
    expect((await call(notes, "notes.list", {})).content).toBe("I keep no notes.")
  })

  test("a title exactly at the cap is kept", async () => {
    const notes = makeNotesApp()
    const title = "t".repeat(MAX_TITLE_CHARS)

    expect((await write(notes, title)).isError).toBeUndefined()
    expect((await call(notes, "notes.read", { title })).content).toContain("kept")
  })

  test("the note past the count is refused, while the ones I keep stay writable", async () => {
    const notes = makeNotesApp()
    for (let index = 0; index < MAX_NOTES; index += 1) {
      expect((await write(notes, `n${index}`)).isError).toBeUndefined()
    }

    const oneTooMany = await write(notes, "one-too-many")
    expect(oneTooMany.isError).toBe(true)
    expect(oneTooMany.content).toContain(String(MAX_NOTES))
    expect((await call(notes, "notes.read", { title: "one-too-many" })).isError).toBe(true)

    expect((await call(notes, "notes.write", { title: "n0", text: "rewritten" })).isError).toBeUndefined()
    expect((await call(notes, "notes.append", { title: "n1", text: " more" })).isError).toBeUndefined()
    expect((await call(notes, "notes.read", { title: "n0" })).content).toContain("rewritten")
  })

  test("a title counts toward the volume of all notes", async () => {
    const notes = makeNotesApp()
    const title = (index: number) => `${index}`.padEnd(MAX_TITLE_CHARS, "t")
    const body = "x".repeat(MAX_NOTE_CHARS)
    // Bodies alone would fit, but every title is volume too.
    const fits = Math.floor(MAX_TOTAL_CHARS / (MAX_NOTE_CHARS + MAX_TITLE_CHARS))
    for (let index = 0; index < fits; index += 1) {
      expect((await write(notes, title(index), body)).isError).toBeUndefined()
    }
    const result = await write(notes, title(fits), body)
    expect(result.isError).toBe(true)
    expect(result.content).toContain(String(MAX_TOTAL_CHARS))
  })

  test("listing 100 notes pages with a stable cursor", async () => {
    const notes = makeNotesApp()
    const titles = Array.from({ length: MAX_NOTES }, (_, index) => `note-${index}`)
    for (const title of titles) await write(notes, title)

    const first = await call(notes, "notes.list", {})
    expect(first.isError).toBeUndefined()
    expect(first.content).toContain(`- ${titles[0]} `)
    expect(first.content).not.toContain(`- ${titles[NOTES_PAGE_SIZE]} `)

    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await call(notes, "notes.list", cursor === undefined ? {} : { cursor })
      expect(page.isError).toBeUndefined()
      pages += 1
      for (const title of titles) if (page.content.includes(`- ${title} `)) seen.push(title)
      cursor = page.content.match(/cursor: (.+)$/m)?.[1]
    } while (cursor !== undefined)

    expect(pages).toBe(Math.ceil(MAX_NOTES / NOTES_PAGE_SIZE))
    expect(seen).toEqual(titles)
  })

  test("a cursor I no longer know is refused plainly", async () => {
    const notes = makeNotesApp()
    await write(notes, "a")

    const result = await call(notes, "notes.list", { cursor: "missing" })
    expect(result.isError).toBe(true)
    expect(result.content).toContain("missing")
  })

  test("notes already kept still read past the caps", async () => {
    const store = inMemoryNotes()
    const oldTitle = "t".repeat(MAX_TITLE_CHARS + 50)
    const oldText = "x".repeat(MAX_NOTE_CHARS - 2)
    store.set(oldTitle, oldText)
    for (let index = 0; index < MAX_NOTES + 5; index += 1) store.set(`old-${index}`, "kept")

    const notes = makeNotesApp({ store })
    expect((await call(notes, "notes.read", { title: oldTitle })).content).toBe(oldText)
    expect((await call(notes, "notes.read", { title: `old-${MAX_NOTES + 4}` })).content).toBe("kept")
    // An existing note is not refused a rewrite just because its title predates the cap.
    expect((await call(notes, "notes.append", { title: oldTitle, text: "!" })).isError).toBeUndefined()
  })
})
