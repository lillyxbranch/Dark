import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeMemoryDatabase, openMemoryDatabase } from "../../../src/vigil/mind/memory/store/schema"

/** The schema version this build migrates a fresh database to. */
const knownVersion = (): number => {
  const db = openMemoryDatabase(":memory:")
  try {
    return (db.query("PRAGMA user_version").get() as { user_version: number }).user_version
  } finally {
    closeMemoryDatabase(db)
  }
}

describe("memory: schema", () => {
  test("a normal database opens at the current schema", () => {
    const db = openMemoryDatabase(":memory:")
    try {
      expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(knownVersion())
      expect(db.query("SELECT 1 AS ok FROM episodes LIMIT 1").get()).toBeNull()
    } finally {
      closeMemoryDatabase(db)
    }
  })

  test("a database from a newer schema is refused, naming both versions", () => {
    const directory = mkdtempSync(join(tmpdir(), "dark-schema-"))
    const file = join(directory, "vigil.db")
    try {
      const raw = new Database(file)
      raw.run("PRAGMA user_version = 999")
      raw.close()

      const attempt = (): string | null => {
        try {
          closeMemoryDatabase(openMemoryDatabase(file))
          return null
        } catch (error) {
          return (error as Error).message
        }
      }

      const message = attempt()
      expect(message).not.toBeNull()
      expect(message).toContain("999")
      expect(message).toContain(String(knownVersion()))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
