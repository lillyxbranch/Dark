import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { closeMemoryDatabase, openMemoryDatabase } from "../../../src/vigil/mind/memory/store/schema"

const tempDatabase = (): { file: string; cleanup: () => void } => {
  const directory = mkdtempSync(join(tmpdir(), "dark-corrupt-"))
  return { file: join(directory, "vigil.db"), cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

/** Write one note, then damage one stored column of it behind the store's back. */
const damagedNote = (
  column: "source_ids",
  value: string,
): { readonly file: string; readonly id: string; readonly cleanup: () => void } => {
  const { file, cleanup } = tempDatabase()
  const memory = makeMemory({ filename: file })
  const note = memory.writeNote({
    kind: "fact",
    subject: "the sun",
    text: "The sun is a star",
    sourceIds: ["episode:1"],
  })
  memory.close()
  const db = openMemoryDatabase(file)
  db.prepare(`UPDATE notes SET ${column} = ? WHERE id = ?`).run(value, Number(note.id.slice("note:".length)))
  closeMemoryDatabase(db)
  return { file, id: note.id, cleanup }
}

describe("memory: corrupt rows", () => {
  test("a note whose stored source ids are not JSON reads as a note with no sources", () => {
    const { file, id, cleanup } = damagedNote("source_ids", "not json")
    try {
      const memory = makeMemory({ filename: file })
      try {
        expect(memory.rememberAbout("the sun").current[0]?.sourceIds).toEqual([])
        expect(memory.recall("star", 5).map((hit) => hit.id)).toEqual([id])
      } finally {
        memory.close()
      }
    } finally {
      cleanup()
    }
  })

  test("a corrupt note row is reported to the operator, never silently dropped", () => {
    const { file, id, cleanup } = damagedNote("source_ids", "not json")
    const reports: { id: string; raw: string }[] = []
    try {
      const memory = makeMemory({
        filename: file,
        onCorrupt: (noteId, raw) => reports.push({ id: noteId, raw }),
      })
      try {
        expect(memory.rememberAbout("the sun").current[0]?.sourceIds).toEqual([])
      } finally {
        memory.close()
      }
      expect(reports).toEqual([{ id, raw: "not json" }])
    } finally {
      cleanup()
    }
  })
})
