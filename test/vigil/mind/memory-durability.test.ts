import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { closeMemoryDatabase, openMemoryDatabase } from "../../../src/vigil/mind/memory/store/schema"
import { nightly } from "../../../src/vigil/mind/sleep/sleep"
import { testMemory } from "../../support/fixtures"
import { fakeSleepModel } from "../../support/sleep"

const tempDatabase = (): { file: string; cleanup: () => void } => {
  const directory = mkdtempSync(join(tmpdir(), "dark-durability-"))
  return { file: join(directory, "vigil.db"), cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

/** Read one line from a child's stdout, so the parent knows when it holds the lock. */
const waitForLine = async (stream: ReadableStream<Uint8Array>, needle: string): Promise<void> => {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let seen = ""
  while (!seen.includes(needle)) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error(`child ended before ${needle}: ${seen}`)
    seen += decoder.decode(chunk.value, { stream: true })
  }
  reader.releaseLock()
}

describe("memory: durability", () => {
  test("opening a room sets the durability pragmas", () => {
    const { file, cleanup } = tempDatabase()
    try {
      const db = openMemoryDatabase(file)
      try {
        expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 })
        expect(db.query("PRAGMA temp_store").get()).toEqual({ temp_store: 2 })
        expect(db.query("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 1000 })
        expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
        expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 })
      } finally {
        closeMemoryDatabase(db)
      }
    } finally {
      cleanup()
    }
  })

  test("a second connection waits behind a writer instead of failing at once", async () => {
    const { file, cleanup } = tempDatabase()
    const memory = makeMemory({ filename: file })
    try {
      memory.writeEpisode({ summary: "before the writer" })
      // A raw connection (no room lock) holds the write lock for half a second.
      const script = `
        import { Database } from "bun:sqlite"
        const db = new Database(${JSON.stringify(file)})
        db.run("BEGIN IMMEDIATE")
        console.log("held")
        setTimeout(() => { db.run("COMMIT"); db.close() }, 500)
      `
      const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
      try {
        await waitForLine(child.stdout, "held")
        const started = Date.now()
        memory.writeEpisode({ summary: "while the other writer held it" })
        const waited = Date.now() - started
        expect(waited).toBeGreaterThanOrEqual(200)
        expect(await child.exited).toBe(0)
      } finally {
        child.kill()
        await child.exited
      }
    } finally {
      memory.close()
      cleanup()
    }
  })

  test("opening a room another process holds fails with a clear message", () => {
    const { file, cleanup } = tempDatabase()
    try {
      const first = makeMemory({ filename: file })
      try {
        expect(() => makeMemory({ filename: file })).toThrow(
          new RegExp(`already in use by process ${process.pid}`),
        )
      } finally {
        first.close()
      }
    } finally {
      cleanup()
    }
  })

  test("a lock left by a dead process is reclaimed", async () => {
    const { file, cleanup } = tempDatabase()
    try {
      const child = Bun.spawn([process.execPath, "-e", ""])
      await child.exited
      writeFileSync(`${file}.lock`, `${child.pid}\n`)

      const memory = makeMemory({ filename: file })
      try {
        expect(readFileSync(`${file}.lock`, "utf8").trim()).toBe(String(process.pid))
      } finally {
        memory.close()
      }
    } finally {
      cleanup()
    }
  })

  test("closing a room releases its lock", () => {
    const { file, cleanup } = tempDatabase()
    try {
      const memory = makeMemory({ filename: file })
      expect(existsSync(`${file}.lock`)).toBe(true)
      memory.close()
      expect(existsSync(`${file}.lock`)).toBe(false)

      const again = makeMemory({ filename: file })
      again.close()
    } finally {
      cleanup()
    }
  })

  test("consolidation folds the write-ahead log back into the database", async () => {
    const mind = testMemory()
    mind.writeEpisode({ summary: "a day to sleep over", ts: "2026-12-19T08:00:00.000Z" })
    const statements: string[] = []
    const original = Database.prototype.run
    Database.prototype.run = function (this: Database, sql: string, ...rest: unknown[]) {
      statements.push(String(sql))
      return original.call(this, sql, ...(rest as []))
    } as typeof original
    try {
      await Effect.runPromise(nightly({ memory: mind, model: fakeSleepModel() }))
    } finally {
      Database.prototype.run = original
      mind.close()
    }
    expect(statements.some((sql) => /wal_checkpoint\s*\(\s*passive\s*\)/i.test(sql))).toBe(true)
  })
})
