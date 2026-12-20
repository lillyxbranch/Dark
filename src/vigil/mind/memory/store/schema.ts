import { Database } from "bun:sqlite"
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs"

/**
 * Schema migrations, keyed by the version they bring the database to.
 *
 * `PRAGMA user_version` records which migration ran last, so an existing
 * memory file upgrades in place and a fresh one starts at the newest shape.
 */
const migrations: readonly (readonly string[])[] = [
  // v1: the episodic journal, with FTS5 keyword index.
  [
    `CREATE TABLE episodes (
       id INTEGER PRIMARY KEY,
       ts TEXT NOT NULL,
       day TEXT NOT NULL,
       kind TEXT NOT NULL,
       summary TEXT NOT NULL,
       detail TEXT NOT NULL DEFAULT '',
       embedding BLOB,
       importance REAL NOT NULL,
       valence REAL NOT NULL,
       strength REAL NOT NULL,
       access_count INTEGER NOT NULL DEFAULT 0,
       last_access TEXT NOT NULL
     )`,
    `CREATE INDEX episodes_day ON episodes(day)`,
    `CREATE VIRTUAL TABLE episodes_fts USING fts5(
       summary, detail,
       content='episodes', content_rowid='id', tokenize='unicode61'
     )`,
    `CREATE TRIGGER episodes_ai AFTER INSERT ON episodes BEGIN
       INSERT INTO episodes_fts(rowid, summary, detail) VALUES (new.id, new.summary, new.detail);
     END`,
    `CREATE TRIGGER episodes_ad AFTER DELETE ON episodes BEGIN
       INSERT INTO episodes_fts(episodes_fts, rowid, summary, detail)
       VALUES ('delete', old.id, old.summary, old.detail);
     END`,
    `CREATE TRIGGER episodes_au AFTER UPDATE ON episodes BEGIN
       INSERT INTO episodes_fts(episodes_fts, rowid, summary, detail)
       VALUES ('delete', old.id, old.summary, old.detail);
       INSERT INTO episodes_fts(rowid, summary, detail) VALUES (new.id, new.summary, new.detail);
     END`,
  ],
  // v2: semantic notes (versioned beliefs), links between memories, FTS5 index.
  [
    `CREATE TABLE notes (
       id INTEGER PRIMARY KEY,
       created TEXT NOT NULL,
       updated TEXT NOT NULL,
       kind TEXT NOT NULL,
       subject TEXT NOT NULL,
       text TEXT NOT NULL,
       embedding BLOB,
       strength REAL NOT NULL,
       valid_from TEXT NOT NULL,
       valid_to TEXT,
       source_ids TEXT NOT NULL DEFAULT '[]',
       access_count INTEGER NOT NULL DEFAULT 0,
       last_access TEXT NOT NULL
     )`,
    `CREATE INDEX notes_subject ON notes(kind, subject)`,
    `CREATE INDEX notes_current ON notes(valid_to)`,
    `CREATE VIRTUAL TABLE notes_fts USING fts5(
       subject, text,
       content='notes', content_rowid='id', tokenize='unicode61'
     )`,
    `CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
       INSERT INTO notes_fts(rowid, subject, text) VALUES (new.id, new.subject, new.text);
     END`,
    `CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
       INSERT INTO notes_fts(notes_fts, rowid, subject, text) VALUES ('delete', old.id, old.subject, old.text);
     END`,
    `CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
       INSERT INTO notes_fts(notes_fts, rowid, subject, text) VALUES ('delete', old.id, old.subject, old.text);
       INSERT INTO notes_fts(rowid, subject, text) VALUES (new.id, new.subject, new.text);
     END`,
    `CREATE TABLE links (
       from_id TEXT NOT NULL,
       to_id TEXT NOT NULL,
       rel TEXT NOT NULL,
       created TEXT NOT NULL,
       PRIMARY KEY (from_id, to_id, rel)
     )`,
    `CREATE INDEX links_to ON links(to_id)`,
  ],
  // v3: threads - the open loops that persist intention across ticks.
  [
    `CREATE TABLE threads (
       id INTEGER PRIMARY KEY,
       title TEXT NOT NULL,
       status TEXT NOT NULL DEFAULT 'open',
       summary TEXT NOT NULL DEFAULT '',
       created TEXT NOT NULL,
       last_touched TEXT NOT NULL
     )`,
    `CREATE INDEX threads_status ON threads(status, last_touched)`,
  ],
  // v4: day pages - one row per day, consolidated nightly.
  [
    `CREATE TABLE days (
       day TEXT PRIMARY KEY,
       page TEXT,
       episode_count INTEGER NOT NULL DEFAULT 0,
       consolidated_at TEXT
     )`,
  ],
  // v5: drives - the felt needs, persisted between ticks and lives.
  [
    `CREATE TABLE drives (
       name TEXT PRIMARY KEY,
       level REAL NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  ],
  // v6: the life record - age as existed beats vs lived ticks, across restarts.
  [
    `CREATE TABLE life (
       id INTEGER PRIMARY KEY CHECK (id = 1),
       born_at TEXT NOT NULL,
       world_beats INTEGER NOT NULL,
       lived_ticks INTEGER NOT NULL,
       boots INTEGER NOT NULL,
       last_seen_at TEXT NOT NULL
     )`,
  ],
  // v7: the durable inbox - inputs that survive a restart until they are consumed.
  [
    `CREATE TABLE inbox (
       id INTEGER PRIMARY KEY,
       item TEXT NOT NULL,
       source TEXT NOT NULL DEFAULT 'operator',
       received_at TEXT NOT NULL,
       consumed_at TEXT
     )`,
    `CREATE INDEX inbox_pending ON inbox(consumed_at)`,
  ],
  // v8: work identity on episodes - a retried tick can never write its episode twice.
  [
    `ALTER TABLE episodes ADD COLUMN work_key TEXT`,
    `CREATE UNIQUE INDEX episodes_work ON episodes(work_key) WHERE work_key IS NOT NULL`,
  ],
  // v9: sleep marks - what consolidation has already slept over, the gist a
  // fading episode is compressed to, and the archive a stale note is set aside
  // in. Nothing is ever deleted: these are states, not removals.
  [
    `ALTER TABLE episodes ADD COLUMN gist TEXT`,
    `ALTER TABLE episodes ADD COLUMN distilled_at TEXT`,
    `ALTER TABLE episodes ADD COLUMN compressed_at TEXT`,
    `ALTER TABLE notes ADD COLUMN archived_at TEXT`,
    `CREATE INDEX episodes_distilled ON episodes(distilled_at)`,
  ],
  // v10: harness state - small facts the harness keeps between lives (the breath).
  [
    `CREATE TABLE harness_state (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  ],
  // v11: persistent counters - the room's quotas and cooldowns reset with the
  // local day, not with the process, so a restart does not refund them.
  [
    `CREATE TABLE counters (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
  ],
  // v12: the parts of my body - which delivered parts are active, and when
  // each was attached. The loader reads this at boot and after every change.
  [
    `CREATE TABLE parts (
       part_id TEXT PRIMARY KEY,
       active INTEGER NOT NULL DEFAULT 0,
       activated_at TEXT
     )`,
  ],
  // v13: proper relational tables for the computer's notes app and chat transcript,
  // replacing whole-blob JSON serialization in harness_state.
  [
    `CREATE TABLE computer_notes (
       title TEXT PRIMARY KEY,
       text TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`,
    `CREATE TABLE chat_messages (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       sender TEXT NOT NULL,
       text TEXT NOT NULL,
       ts TEXT NOT NULL
     )`,
  ],
  // v14: memory ages in the room's local beats - the beat a memory was written
  // at and the beat it was last touched at. Nullable on purpose: rows written
  // before this migration keep only their wall timestamps and fall back to them.
  [
    `ALTER TABLE episodes ADD COLUMN local_beat INTEGER`,
    `ALTER TABLE episodes ADD COLUMN last_access_beat INTEGER`,
    `ALTER TABLE notes ADD COLUMN local_beat INTEGER`,
    `ALTER TABLE notes ADD COLUMN last_access_beat INTEGER`,
  ],
  // v15: the lingering thought moved from a reflection note to harness state.
  // Notes filed under its old subject are beliefs the mind no longer holds:
  // set aside (archived), never deleted.
  [
    `UPDATE notes
       SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE subject = 'still on my mind' AND archived_at IS NULL`,
  ],
  // v16: the cold archive - raw episode detail set aside when an episode is
  // compressed, so the hot tables keep only summary and gist. Memory reads it
  // back by id, on demand; nothing in the hot path joins it.
  [
    `CREATE TABLE IF NOT EXISTS episode_archive (
       episode_id INTEGER PRIMARY KEY,
       detail TEXT NOT NULL DEFAULT '',
       archived_at TEXT NOT NULL
     )`,
  ],
]

/**
 * Per-room mount locks, keyed by the connection holding them.
 *
 * One connection per room already keeps a process's writers in line; the lock
 * file covers a second Dark process trying to mount the same room. It holds
 * the mounting PID, and a lock whose PID is no longer alive is stale and is
 * reclaimed on the next open.
 */
const roomLocks = new WeakMap<Database, () => void>()

const lockHolder = (path: string): number | null => {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Another user's process cannot be signalled by us, but it is alive.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Create the lock file with its PID already written: it never exists empty. */
const createLock = (path: string): void => {
  const staged = `${path}.${process.pid}.tmp`
  writeFileSync(staged, `${process.pid}\n`)
  try {
    linkSync(staged, path)
  } finally {
    rmSync(staged, { force: true })
  }
}

const acquireRoomLock = (filename: string): (() => void) => {
  const path = `${filename}.lock`
  for (let attempt = 0; ; attempt++) {
    try {
      createLock(path)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const holder = lockHolder(path)
      if (holder !== null && processAlive(holder)) {
        throw new Error(`Room database ${filename} is already in use by process ${holder} (lock: ${path}).`)
      }
      // The holder died, or left an unreadable lock: reclaim it once.
      if (attempt > 0) throw new Error(`Room database ${filename} is locked by another process (lock: ${path}).`)
      rmSync(path, { force: true })
    }
  }
  return () => {
    // Only remove our own lock: a stale one may have been reclaimed meanwhile.
    if (lockHolder(path) === process.pid) rmSync(path, { force: true })
  }
}

/** Open (or create) a memory database and bring its schema up to date. */
export const openMemoryDatabase = (filename: string): Database => {
  // :memory: lives entirely in this process, so it has nothing to lock.
  const release = filename === ":memory:" ? null : acquireRoomLock(filename)
  try {
    const db = new Database(filename, { strict: true })
    // Wait for another writer instead of failing at once, keep temporary
    // b-trees in memory, and fold the WAL back every 1000 pages rather than
    // letting it grow until close.
    db.run("PRAGMA busy_timeout = 5000")
    db.run("PRAGMA temp_store = MEMORY")
    db.run("PRAGMA wal_autocheckpoint = 1000")
    // WAL keeps readers and the writer from blocking each other; NORMAL is the
    // right durability trade for a mind that can lose one tick on power loss.
    db.run("PRAGMA journal_mode = WAL")
    db.run("PRAGMA synchronous = NORMAL")
    // Incremental auto-vacuum lets maintenance give freed pages back to the
    // filesystem a few at a time instead of rewriting the whole file. It only
    // takes on creation; an older file is converted by its first maintenance.
    db.run("PRAGMA auto_vacuum = INCREMENTAL")
    migrate(db)
    if (release !== null) roomLocks.set(db, release)
    return db
  } catch (error) {
    release?.()
    throw error
  }
}

/** Close a memory database and release the room lock it was mounted with. */
export const closeMemoryDatabase = (db: Database): void => {
  const release = roomLocks.get(db)
  roomLocks.delete(db)
  try {
    db.close()
  } finally {
    release?.()
  }
}

const migrate = (db: Database): void => {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | null
  const current = row?.user_version ?? 0
  // A database written by a newer Dark cannot be read by this older one: its
  // tables may already mean something else. Refuse it instead of running zero
  // migrations and proceeding as if the schema were current.
  if (current > migrations.length) {
    throw new Error(
      `Memory database schema version ${current} is newer than this Dark knows (${migrations.length}). Refusing to open it.`,
    )
  }
  for (let version = current; version < migrations.length; version++) {
    const statements = migrations[version] ?? []
    db.transaction(() => {
      for (const statement of statements) db.run(statement)
      db.run(`PRAGMA user_version = ${version + 1}`)
    })()
  }
}
