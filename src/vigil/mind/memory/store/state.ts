import type { Database } from "bun:sqlite"
import {
  type DriveRow,
  type InboxRow,
  type LifeRow,
  type PartRow,
  toInboxItem,
  toLife,
  toPartState,
} from "./rows"
import type { DriveState, InboxInput, InboxItem, LifeRecord, LifeStep, PartState } from "../types"

/** Escape LIKE's wildcards so a prefix matches itself, literally. */
const escapeLike = (text: string): string => text.replace(/[\\%_]/g, "\\$&")

export const makeStateStore = (db: Database, now: () => Date) => {
  const getLife = db.prepare(`SELECT * FROM life WHERE id = 1`)
  const putLife = db.prepare(`
    INSERT INTO life (id, born_at, world_beats, lived_ticks, boots, last_seen_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      born_at = excluded.born_at, world_beats = excluded.world_beats,
      lived_ticks = excluded.lived_ticks, boots = excluded.boots,
      last_seen_at = excluded.last_seen_at
  `)
  const insertInbox = db.prepare(`
    INSERT INTO inbox (item, source, received_at) VALUES (?, ?, ?) RETURNING *
  `)
  const pendingInboxAll = db.prepare(`SELECT * FROM inbox WHERE consumed_at IS NULL ORDER BY id`)
  const pendingInboxLimited = db.prepare(`SELECT * FROM inbox WHERE consumed_at IS NULL ORDER BY id LIMIT ?`)
  const readDriveRows = db.prepare(`SELECT name, level, updated_at FROM drives ORDER BY name`)
  const clearDrives = db.prepare(`DELETE FROM drives`)
  const saveDrive = db.prepare(`INSERT INTO drives (name, level, updated_at) VALUES (?, ?, ?)`)
  const readStateRow = db.prepare(`SELECT value FROM harness_state WHERE key = ?`)
  const readStateRowsByPrefix = db.prepare(
    `SELECT key, value FROM harness_state WHERE key LIKE ? ESCAPE '\\' ORDER BY key`,
  )
  const saveStateRow = db.prepare(`
    INSERT INTO harness_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `)
  const deleteStateRow = db.prepare(`DELETE FROM harness_state WHERE key = ?`)
  const readCounterRow = db.prepare(`SELECT value FROM counters WHERE key = ?`)
  const saveCounterRow = db.prepare(`
    INSERT INTO counters (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `)
  const allParts = db.prepare(`SELECT part_id, active, activated_at FROM parts ORDER BY part_id`)
  const getPart = db.prepare(`SELECT part_id, active, activated_at FROM parts WHERE part_id = ?`)
  const putPart = db.prepare(`
    INSERT INTO parts (part_id, active, activated_at) VALUES (?, ?, ?)
    ON CONFLICT(part_id) DO UPDATE SET active = excluded.active, activated_at = excluded.activated_at
  `)
  const getComputerNote = db.prepare(`SELECT text FROM computer_notes WHERE title = ?`)
  const putComputerNote = db.prepare(`
    INSERT INTO computer_notes (title, text, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(title) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at
  `)
  const allComputerNoteTitles = db.prepare(`SELECT title FROM computer_notes ORDER BY rowid`)
  const sumComputerNotesLen = db.prepare(`SELECT COALESCE(SUM(LENGTH(text)), 0) AS total FROM computer_notes`)
  const insertChatMessage = db.prepare(`INSERT INTO chat_messages (sender, text, ts) VALUES (?, ?, ?)`)
  const selectRecentChat = db.prepare(`
    SELECT sender, text, ts FROM (
      SELECT id, sender, text, ts FROM chat_messages ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC
  `)

  const saveLife = (record: LifeRecord): LifeRecord => {
    putLife.run(record.bornAt, record.worldBeats, record.livedTicks, record.boots, record.lastSeenAt)
    return record
  }

  const consumeInbox = (ids: readonly number[]): void => {
    if (ids.length === 0) return
    const placeholders = ids.map(() => "?").join(", ")
    db.prepare(`UPDATE inbox SET consumed_at = ? WHERE id IN (${placeholders}) AND consumed_at IS NULL`).run(
      now().toISOString(),
      ...ids,
    )
  }

  return {
    life: (): LifeRecord | null => {
      const row = getLife.get() as LifeRow | null
      return row === null ? null : toLife(row)
    },

    saveLife,

    enqueueInbox: (input: InboxInput): InboxItem =>
      toInboxItem(insertInbox.get(input.item, input.source ?? "operator", now().toISOString()) as InboxRow),

    pendingInbox: (limit?: number): readonly InboxItem[] =>
      (limit === undefined
        ? (pendingInboxAll.all() as InboxRow[])
        : (pendingInboxLimited.all(limit) as InboxRow[])
      ).map(toInboxItem),

    consumeInbox,

    advanceLife: (step: LifeStep): LifeRecord => {
      db.transaction(() => {
        consumeInbox(step.consumed ?? [])
        saveLife(step.life)
      })()
      return step.life
    },

    drives: (): DriveState | null => {
      const rows = readDriveRows.all() as DriveRow[]
      if (rows.length === 0) return null
      return {
        levels: Object.fromEntries(rows.map((row) => [row.name, row.level])),
        updatedAt: rows[0]!.updated_at,
      }
    },

    writeDrives: (levels: Readonly<Record<string, number>>, feltAt?: string): DriveState => {
      // The caller may know when the levels were true (a tick's wake) - a
      // readable time is kept verbatim so drift never restarts at the write.
      const at = feltAt !== undefined && !Number.isNaN(Date.parse(feltAt)) ? feltAt : now().toISOString()
      db.transaction(() => {
        clearDrives.run()
        for (const [name, level] of Object.entries(levels)) saveDrive.run(name, level, at)
      })()
      return { levels: { ...levels }, updatedAt: at }
    },

    readState: (key: string): string | null =>
      (readStateRow.get(key) as { value: string } | null)?.value ?? null,

    writeState: (key: string, value: string): void => {
      saveStateRow.run(key, value, now().toISOString())
    },

    readStates: (prefix: string): readonly { readonly key: string; readonly value: string }[] =>
      readStateRowsByPrefix.all(`${escapeLike(prefix)}%`) as { key: string; value: string }[],

    deleteState: (key: string): void => {
      deleteStateRow.run(key)
    },

    readCounter: (key: string): string | null =>
      (readCounterRow.get(key) as { value: string } | null)?.value ?? null,

    writeCounter: (key: string, value: string): void => {
      saveCounterRow.run(key, value, now().toISOString())
    },

    parts: (): readonly PartState[] => (allParts.all() as PartRow[]).map(toPartState),

    setPart: (partId: string, active: boolean, activatedAt: string | null): PartState => {
      putPart.run(partId, active ? 1 : 0, activatedAt)
      return toPartState(getPart.get(partId) as PartRow)
    },

    readComputerNote: (title: string): string | undefined =>
      (getComputerNote.get(title) as { text: string } | null)?.text,

    writeComputerNote: (title: string, text: string): void => {
      putComputerNote.run(title, text, now().toISOString())
    },

    computerNoteTitles: (): readonly string[] =>
      (allComputerNoteTitles.all() as { title: string }[]).map((row) => row.title),

    computerNotesLength: (): number =>
      (sumComputerNotesLen.get() as { total: number } | null)?.total ?? 0,

    appendChatMessage: (entry: { readonly from: string; readonly text: string; readonly ts: string }): void => {
      insertChatMessage.run(entry.from, entry.text, entry.ts)
    },

    recentChatMessages: (
      limit: number,
    ): readonly { readonly from: string; readonly text: string; readonly ts: string }[] =>
      (selectRecentChat.all(limit) as { sender: string; text: string; ts: string }[]).map((row) => ({
        from: row.sender,
        text: row.text,
        ts: row.ts,
      })),
  }
}
