import { cosineSimilarity, decodeEmbedding, encodeEmbedding } from "./embedding"
import {
  ageInDays,
  importanceFactor,
  recency,
  reciprocalRank,
  rerankScore,
  retention,
  stabilityDays,
} from "./ranking"
import { openMemoryDatabase } from "./schema"

/** A reference to one memory across the tables: `episode:12`, `note:3`, ... */
export type MemoryId = string

export interface EpisodeInput {
  readonly summary: string
  readonly detail?: string
  readonly kind?: string
  /** ISO timestamp; defaults to the service clock. */
  readonly ts?: string
  /**
   * The local day this experience belongs to, `YYYY-MM-DD`. Days are the
   * room's own (local beats), so the tick passes its moment's day; without
   * one the wall date of `ts` is the best a bare write can do.
   */
  readonly day?: string
  /** 1..10, how much this experience mattered. */
  readonly importance?: number
  /** -1..1, how it felt. */
  readonly valence?: number
  readonly embedding?: readonly number[]
  /**
   * What work this episode records. Writing the same work again returns the
   * first episode instead of a second one - a retried tick cannot duplicate it.
   */
  readonly workKey?: string
}

export interface Episode {
  readonly id: MemoryId
  readonly type: "episode"
  readonly ts: string
  readonly day: string
  readonly kind: string
  readonly summary: string
  readonly detail: string
  readonly importance: number
  readonly valence: number
  readonly strength: number
  readonly accessCount: number
  readonly lastAccess: string
  /** The compressed form a fading episode is reduced to; `null` while it is whole. */
  readonly gist: string | null
  /** When the episode was slept over for fact extraction; `null` until then. */
  readonly distilledAt: string | null
  /** When the episode was compressed to its gist; `null` while it is whole. */
  readonly compressedAt: string | null
}

export interface RecallHit {
  readonly id: MemoryId
  readonly type: "episode" | "note"
  readonly text: string
  readonly score: number
}

export type NoteKind = "fact" | "concept" | "skill" | "reflection"

export interface NoteInput {
  readonly kind: NoteKind
  /** What the note is about; a new note on the same subject versions the old one. */
  readonly subject: string
  readonly text: string
  readonly sourceIds?: readonly MemoryId[]
  readonly embedding?: readonly number[]
  /** 0..1, how strongly held the belief is; defaults to a fresh 0.5. */
  readonly strength?: number
}

export interface Note {
  readonly id: MemoryId
  readonly type: "note"
  readonly kind: NoteKind
  readonly subject: string
  readonly text: string
  readonly strength: number
  readonly accessCount: number
  readonly validFrom: string
  /** `null` while this is the current belief; set when superseded. */
  readonly validTo: string | null
  /** `null` while the note is in play; set when it is archived, never deleted. */
  readonly archivedAt: string | null
  readonly sourceIds: readonly MemoryId[]
}

export interface Link {
  readonly from: MemoryId
  readonly to: MemoryId
  readonly rel: string
}

export type ThreadStatus = "open" | "done" | "abandoned"

export interface ThreadInput {
  readonly title: string
  readonly summary?: string
}

export interface ThreadPatch {
  readonly title?: string
  readonly summary?: string
  readonly status?: ThreadStatus
}

/** One open loop: a goal or intention that outlives a single tick. */
export interface Thread {
  readonly id: MemoryId
  readonly type: "thread"
  readonly title: string
  readonly status: ThreadStatus
  readonly summary: string
  readonly createdAt: string
  readonly lastTouched: string
}

/** What `touch` hands back: the strengthened memory itself. */
export type TouchedMemory = Episode | Note | Thread

export interface DayPageInput {
  /** Calendar day, `YYYY-MM-DD`. */
  readonly day: string
  /** The night's summary of that day. */
  readonly page: string
}

/** One input waiting in the durable inbox: an operator note, a chat line, a clock event. */
export interface InboxItem {
  readonly id: number
  readonly item: string
  readonly source: string
  readonly receivedAt: string
}

export interface InboxInput {
  readonly item: string
  /** Where it came from: `operator` (the default), `chat`, `clock`, a sense's name. */
  readonly source?: string
}

/** One step of life to checkpoint: what it consumed and where it aged to. */
export interface LifeStep {
  /** Inbox rows this step handled. */
  readonly consumed?: readonly number[]
  readonly life: LifeRecord
}

/**
 * Vigil's age: how much world time it has existed through and how much of it it
 * actually lived. The difference is lost time - downtime, failed ticks, sleeps.
 */
export interface LifeRecord {
  readonly bornAt: string
  /** World beats since birth: time that passed, lived or not. */
  readonly worldBeats: number
  /** Ticks that were actually lived to their rest. */
  readonly livedTicks: number
  readonly boots: number
  /** The last wall-clock moment this life was known to be alive. */
  readonly lastSeenAt: string
}

/** One day of Vigil's life: its page, how many episodes it held, when it was written. */
export interface DayPage {
  readonly day: string
  /** The consolidated summary, `null` until the day has been written up. */
  readonly page: string | null
  readonly episodeCount: number
  readonly consolidatedAt: string | null
}

/** One part of my body as the mind records it: attached or not, and since when. */
export interface PartState {
  readonly partId: string
  readonly active: boolean
  readonly activatedAt: string | null
}

export interface EntityMemory {
  readonly entity: string
  /** The current belief(s) about the entity. */
  readonly current: readonly Note[]
  /** Superseded versions, newest first - what was believed before. */
  readonly history: readonly Note[]
  readonly episodes: readonly Episode[]
  readonly links: readonly Link[]
}

/**
 * A memory as decay sees it: how much of it is left, and whether sleep has
 * already compressed or archived it.
 */
export interface FadingMemory {
  readonly id: MemoryId
  readonly type: "episode" | "note"
  /** What would surface if this memory were recalled: the gist once compressed. */
  readonly text: string
  /** 0..1: episode importance, note strength. */
  readonly importance: number
  /** `R = exp(-Δt / S)` at the moment it was measured. */
  readonly retention: number
  readonly compressed: boolean
  readonly archived: boolean
}

/**
 * How I felt last time I woke: the drive levels I left behind and when.
 * Drift is measured from `updatedAt`, so a restart resumes where feeling stopped.
 */
export interface DriveState {
  readonly levels: Readonly<Record<string, number>>
  readonly updatedAt: string
}

export interface MemoryOptions {
  /** SQLite filename; defaults to an in-memory database. */
  readonly filename?: string
  /** Injected clock so tests are deterministic. */
  readonly now?: () => Date
  /** Text embedder used for vector recall; without one recall is keyword-only. */
  readonly embed?: (text: string) => readonly number[]
}

export interface Memory {
  readonly writeEpisode: (input: EpisodeInput) => Episode
  readonly writeNote: (input: NoteInput) => Note
  readonly openThread: (input: ThreadInput) => Thread
  readonly updateThread: (id: MemoryId, patch: ThreadPatch) => Thread | null
  readonly rememberAbout: (entity: string) => EntityMemory
  readonly recall: (query: string, k: number) => readonly RecallHit[]
  readonly openLoops: () => readonly Thread[]
  readonly dayPage: (day: string) => DayPage | null
  readonly writeDayPage: (input: DayPageInput) => DayPage
  readonly link: (from: MemoryId, to: MemoryId, rel: string) => Link
  readonly touch: (id: MemoryId) => TouchedMemory | null
  /** Days with episodes whose page is missing or older than their latest episode. */
  readonly unconsolidatedDays: () => readonly string[]
  /** Every episode of one day, oldest first. */
  readonly episodesOfDay: (day: string) => readonly Episode[]
  /** Every written day page, oldest day first. */
  readonly dayPages: () => readonly DayPage[]
  /** Episodes not yet distilled into facts and reflections, oldest first. */
  readonly undistilledEpisodes: (limit: number) => readonly Episode[]
  /** Mark episodes as distilled; already-marked episodes keep their timestamp. Returns how many changed. */
  readonly markDistilled: (ids: readonly MemoryId[]) => number
  /** Compress an episode to its gist. The episode is never deleted; a second call is a no-op. */
  readonly compressEpisode: (id: MemoryId, gist: string) => Episode | null
  /** Set a note aside without invalidating or deleting it. A second call is a no-op. */
  readonly archiveNote: (id: MemoryId) => Note | null
  /** Notes currently in play: valid and not archived, oldest first. */
  readonly currentNotes: () => readonly Note[]
  /** The memories time is wearing away, most faded first, for decay and rehearsal. */
  readonly fadingMemories: (limit: number) => readonly FadingMemory[]
  /** The one life record, or null before the first boot. */
  readonly life: () => LifeRecord | null
  readonly saveLife: (record: LifeRecord) => LifeRecord
  /** Queue an input durably; it stays pending until consumed. */
  readonly enqueueInbox: (input: InboxInput) => InboxItem
  /** The oldest pending inputs, bounded. */
  readonly pendingInbox: (limit?: number) => readonly InboxItem[]
  /** Mark inputs as handled. Idempotent: consumed inputs never return. */
  readonly consumeInbox: (ids: readonly number[]) => void
  /**
   * One durable step of life: its inputs are consumed and the life record
   * advances together, so a crash can never separate them.
   */
  readonly advanceLife: (step: LifeStep) => LifeRecord
  /** The drives I last left behind, or null if I have never felt anything. */
  readonly drives: () => DriveState | null
  /** Persist how I feel now; replaces the previous state. */
  readonly writeDrives: (levels: Readonly<Record<string, number>>) => DriveState
  /** A small harness fact kept between lives (the breath), or null if never written. */
  readonly readState: (key: string) => string | null
  /** Keep a harness fact; writing the same key again replaces it. */
  readonly writeState: (key: string, value: string) => void
  /** A durable counter (the room's quotas), or null if never written. */
  readonly readCounter: (key: string) => string | null
  /** Keep a durable counter; writing the same key again replaces it. */
  readonly writeCounter: (key: string, value: string) => void
  /** Every part of my body that was ever recorded, by id. */
  readonly parts: () => readonly PartState[]
  /** Record whether a part is attached; returns the part as stored. */
  readonly setPart: (partId: string, active: boolean, activatedAt: string | null) => PartState
  readonly close: () => void
}

interface EpisodeRow {
  readonly id: number
  readonly ts: string
  readonly day: string
  readonly kind: string
  readonly summary: string
  readonly detail: string
  readonly embedding: Uint8Array | null
  readonly importance: number
  readonly valence: number
  readonly strength: number
  readonly access_count: number
  readonly last_access: string
  readonly gist: string | null
  readonly distilled_at: string | null
  readonly compressed_at: string | null
}

interface NoteRow {
  readonly id: number
  readonly created: string
  readonly updated: string
  readonly kind: NoteKind
  readonly subject: string
  readonly text: string
  readonly embedding: Uint8Array | null
  readonly strength: number
  readonly valid_from: string
  readonly valid_to: string | null
  readonly archived_at: string | null
  readonly source_ids: string
  readonly access_count: number
  readonly last_access: string
}

interface ThreadRow {
  readonly id: number
  readonly title: string
  readonly status: ThreadStatus
  readonly summary: string
  readonly created: string
  readonly last_touched: string
}

interface DayRow {
  readonly day: string
  readonly page: string | null
  readonly episode_count: number
  readonly consolidated_at: string | null
}

interface LifeRow {
  readonly born_at: string
  readonly world_beats: number
  readonly lived_ticks: number
  readonly boots: number
  readonly last_seen_at: string
}

interface InboxRow {
  readonly id: number
  readonly item: string
  readonly source: string
  readonly received_at: string
  readonly consumed_at: string | null
}

interface DriveRow {
  readonly name: string
  readonly level: number
  readonly updated_at: string
}

interface PartRow {
  readonly part_id: string
  readonly active: number
  readonly activated_at: string | null
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** How many rows each retrieval method contributes before reranking. */
const CANDIDATE_LIMIT = 50

interface Candidate {
  readonly id: MemoryId
  readonly type: "episode" | "note"
  readonly text: string
  /** When the memory was last lived or accessed, for recency and retention. */
  readonly lastAccess: string
  readonly importance01: number
  readonly accessCount: number
  readonly fused: number
}

const toEpisode = (row: EpisodeRow): Episode => ({
  id: `episode:${row.id}`,
  type: "episode",
  ts: row.ts,
  day: row.day,
  kind: row.kind,
  summary: row.summary,
  detail: row.detail,
  importance: row.importance,
  valence: row.valence,
  strength: row.strength,
  accessCount: row.access_count,
  lastAccess: row.last_access,
  gist: row.gist,
  distilledAt: row.distilled_at,
  compressedAt: row.compressed_at,
})

const toNote = (row: NoteRow): Note => ({
  id: `note:${row.id}`,
  type: "note",
  kind: row.kind,
  subject: row.subject,
  text: row.text,
  strength: row.strength,
  accessCount: row.access_count,
  validFrom: row.valid_from,
  validTo: row.valid_to,
  archivedAt: row.archived_at,
  sourceIds: JSON.parse(row.source_ids) as MemoryId[],
})

const toThread = (row: ThreadRow): Thread => ({
  id: `thread:${row.id}`,
  type: "thread",
  title: row.title,
  status: row.status,
  summary: row.summary,
  createdAt: row.created,
  lastTouched: row.last_touched,
})

const toDayPage = (row: DayRow): DayPage => ({
  day: row.day,
  page: row.page,
  episodeCount: row.episode_count,
  consolidatedAt: row.consolidated_at,
})

const toLife = (row: LifeRow): LifeRecord => ({
  bornAt: row.born_at,
  worldBeats: row.world_beats,
  livedTicks: row.lived_ticks,
  boots: row.boots,
  lastSeenAt: row.last_seen_at,
})

const toInboxItem = (row: InboxRow): InboxItem => ({
  id: row.id,
  item: row.item,
  source: row.source,
  receivedAt: row.received_at,
})

const toPartState = (row: PartRow): PartState => ({
  partId: row.part_id,
  active: row.active === 1,
  activatedAt: row.activated_at,
})

/** Turn free text into a safe FTS5 MATCH expression (any term may match). */
export const toFtsQuery = (query: string): string | null => {
  const terms = query.match(/[\p{L}\p{N}_]+/gu)
  if (terms === null || terms.length === 0) return null
  return terms.map((term) => `"${term}"`).join(" OR ")
}

interface ParsedMemoryId {
  readonly type: "episode" | "note" | "thread"
  readonly rowId: number
}

/** Split a public memory id like `episode:12` back into table and row. */
export const parseMemoryId = (id: MemoryId): ParsedMemoryId | null => {
  const match = /^(episode|note|thread):(\d+)$/.exec(id)
  if (match === null) return null
  return { type: match[1] as ParsedMemoryId["type"], rowId: Number(match[2]) }
}

export const makeMemory = (options: MemoryOptions = {}): Memory => {
  const db = openMemoryDatabase(options.filename ?? ":memory:")
  const now = options.now ?? (() => new Date())

  const insertEpisode = db.prepare(`
    INSERT INTO episodes (ts, day, kind, summary, detail, embedding, importance, valence, strength, last_access, work_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `)
  const episodeByWork = db.prepare(`SELECT * FROM episodes WHERE work_key = ?`)
  const getEpisode = db.prepare(`SELECT * FROM episodes WHERE id = ?`)
  const searchEpisodes = db.prepare(`
    SELECT e.* FROM episodes_fts f JOIN episodes e ON e.id = f.rowid
    WHERE episodes_fts MATCH ?
    ORDER BY bm25(episodes_fts)
    LIMIT ?
  `)
  const insertNote = db.prepare(`
    INSERT INTO notes (created, updated, kind, subject, text, embedding, strength, valid_from, source_ids, last_access)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `)
  const getNote = db.prepare(`SELECT * FROM notes WHERE id = ?`)
  const findCurrentNote = db.prepare(`
    SELECT * FROM notes WHERE kind = ? AND subject = ? AND valid_to IS NULL ORDER BY id DESC LIMIT 1
  `)
  const closeNote = db.prepare(`UPDATE notes SET valid_to = ?, updated = ? WHERE id = ?`)
  const insertLink = db.prepare(`INSERT OR IGNORE INTO links (from_id, to_id, rel, created) VALUES (?, ?, ?, ?)`)
  const searchNotes = db.prepare(`
    SELECT n.* FROM notes_fts f JOIN notes n ON n.id = f.rowid
    WHERE notes_fts MATCH ? AND n.valid_to IS NULL AND n.archived_at IS NULL
    ORDER BY bm25(notes_fts)
    LIMIT ?
  `)
  const notesBySubject = db.prepare(`SELECT * FROM notes WHERE subject = ? ORDER BY id DESC`)
  const linksAboutSubject = db.prepare(`
    SELECT from_id, to_id, rel FROM links
    WHERE from_id IN (SELECT 'note:' || id FROM notes WHERE subject = ?)
       OR to_id IN (SELECT 'note:' || id FROM notes WHERE subject = ?)
    ORDER BY from_id, to_id, rel
  `)
  // Strengthening with diminishing returns: each touch gains a smaller share
  // of what is left to gain, and harder-won strength makes decay slower.
  const touchEpisode = db.prepare(`
    UPDATE episodes
    SET access_count = access_count + 1, last_access = ?,
        strength = strength + (1 - strength) / (2 + access_count)
    WHERE id = ? RETURNING *
  `)
  const touchNote = db.prepare(`
    UPDATE notes
    SET access_count = access_count + 1, last_access = ?,
        strength = strength + (1 - strength) / (2 + access_count),
        archived_at = NULL
    WHERE id = ? RETURNING *
  `)
  const insertThread = db.prepare(`
    INSERT INTO threads (title, status, summary, created, last_touched)
    VALUES (?, 'open', ?, ?, ?)
    RETURNING *
  `)
  const updateThreadStmt = db.prepare(`
    UPDATE threads
    SET title = COALESCE(?, title), summary = COALESCE(?, summary),
        status = COALESCE(?, status), last_touched = ?
    WHERE id = ? RETURNING *
  `)
  const touchThread = db.prepare(`UPDATE threads SET last_touched = ? WHERE id = ? RETURNING *`)
  const openThreads = db.prepare(`SELECT * FROM threads WHERE status = 'open' ORDER BY last_touched DESC, id DESC`)
  // Writing an episode counts it into its day, creating the day on first sight.
  const bumpDay = db.prepare(`
    INSERT INTO days (day, episode_count) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET episode_count = episode_count + 1
  `)
  const writeDay = db.prepare(`
    INSERT INTO days (day, page, episode_count, consolidated_at)
    VALUES (?, ?, (SELECT COUNT(*) FROM episodes WHERE day = ?), ?)
    ON CONFLICT(day) DO UPDATE SET page = excluded.page,
      episode_count = excluded.episode_count, consolidated_at = excluded.consolidated_at
  `)
  const getDay = db.prepare(`SELECT * FROM days WHERE day = ?`)
  const pendingDaysStmt = db.prepare(`
    SELECT day FROM days d
    WHERE d.page IS NULL
       OR d.consolidated_at < (SELECT MAX(e.ts) FROM episodes e WHERE e.day = d.day)
    ORDER BY d.day
  `)
  const episodesOfDayStmt = db.prepare(`SELECT * FROM episodes WHERE day = ? ORDER BY id`)
  const allDayPagesStmt = db.prepare(`SELECT * FROM days WHERE page IS NOT NULL ORDER BY day`)
  const undistilledStmt = db.prepare(`SELECT * FROM episodes WHERE distilled_at IS NULL ORDER BY id LIMIT ?`)
  const markDistilledStmt = db.prepare(
    `UPDATE episodes SET distilled_at = ? WHERE id = ? AND distilled_at IS NULL`,
  )
  const compressStmt = db.prepare(`
    UPDATE episodes SET gist = ?, compressed_at = ?
    WHERE id = ? AND compressed_at IS NULL RETURNING *
  `)
  const archiveStmt = db.prepare(`
    UPDATE notes SET archived_at = ? WHERE id = ? AND archived_at IS NULL RETURNING *
  `)
  const currentNotesStmt = db.prepare(
    `SELECT * FROM notes WHERE valid_to IS NULL AND archived_at IS NULL ORDER BY id`,
  )
  const allEpisodesStmt = db.prepare(`SELECT * FROM episodes ORDER BY id`)
  const liveNotesStmt = db.prepare(`SELECT * FROM notes WHERE valid_to IS NULL ORDER BY id`)
  const embeddableEpisodes = db.prepare(`SELECT * FROM episodes WHERE embedding IS NOT NULL`)
  const embeddableNotes = db.prepare(
    `SELECT * FROM notes WHERE embedding IS NOT NULL AND valid_to IS NULL AND archived_at IS NULL`,
  )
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

  const readDriveRows = db.prepare(`SELECT name, level, updated_at FROM drives ORDER BY name`)
  const clearDrives = db.prepare(`DELETE FROM drives`)
  const saveDrive = db.prepare(`INSERT INTO drives (name, level, updated_at) VALUES (?, ?, ?)`)
  const readStateRow = db.prepare(`SELECT value FROM harness_state WHERE key = ?`)
  const saveStateRow = db.prepare(`
    INSERT INTO harness_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `)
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

  /** Gather every candidate any retrieval method found, fused with RRF. */
  const gatherCandidates = (query: string): Candidate[] => {
    const candidates = new Map<MemoryId, Candidate>()
    const add = (id: MemoryId, rank: number, make: () => Omit<Candidate, "id" | "fused">): void => {
      const prior = candidates.get(id)
      const fused = reciprocalRank(rank) + (prior?.fused ?? 0)
      candidates.set(id, { ...(prior ?? make()), id, fused })
    }

    const match = toFtsQuery(query)
    if (match !== null) {
      const episodeHits = searchEpisodes.all(match, CANDIDATE_LIMIT) as EpisodeRow[]
      episodeHits.forEach((row, index) =>
        add(`episode:${row.id}`, index + 1, () => ({
          type: "episode",
          text: row.gist ?? row.summary,
          lastAccess: row.last_access,
          importance01: importanceFactor(row.importance / 10),
          accessCount: row.access_count,
        })),
      )

      const noteHits = searchNotes.all(match, CANDIDATE_LIMIT) as NoteRow[]
      noteHits.forEach((row, index) =>
        add(`note:${row.id}`, index + 1, () => ({
          type: "note",
          text: row.text,
          lastAccess: row.last_access,
          importance01: importanceFactor(row.strength),
          accessCount: row.access_count,
        })),
      )
    }

    // Vector easiness: no ANN index in v0.1, so rank every embedded memory.
    const queryEmbedding = options.embed?.(query)
    if (queryEmbedding !== undefined) {
      const fuseVectors = <Row extends { readonly embedding: Uint8Array | null }>(
        rows: readonly Row[],
        describe: (row: Row) => { readonly id: MemoryId; readonly make: () => Omit<Candidate, "id" | "fused"> },
      ): void => {
        rows
          .map((row) => ({
            ...describe(row),
            similarity: cosineSimilarity(queryEmbedding, decodeEmbedding(row.embedding as Uint8Array)),
          }))
          .filter((entry) => entry.similarity > 0)
          .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id))
          .slice(0, CANDIDATE_LIMIT)
          .forEach((entry, index) => add(entry.id, index + 1, entry.make))
      }

      fuseVectors(embeddableEpisodes.all() as EpisodeRow[], (row) => ({
        id: `episode:${row.id}`,
        make: () => ({
          type: "episode",
          text: row.gist ?? row.summary,
          lastAccess: row.last_access,
          importance01: importanceFactor(row.importance / 10),
          accessCount: row.access_count,
        }),
      }))
      fuseVectors(embeddableNotes.all() as NoteRow[], (row) => ({
        id: `note:${row.id}`,
        make: () => ({
          type: "note",
          text: row.text,
          lastAccess: row.last_access,
          importance01: importanceFactor(row.strength),
          accessCount: row.access_count,
        }),
      }))
    }

    return [...candidates.values()]
  }

  return {
    writeEpisode: (input) => {
      // A retried piece of work finds its first episode and writes nothing new.
      if (input.workKey !== undefined) {
        const existing = episodeByWork.get(input.workKey) as EpisodeRow | null
        if (existing !== null) return toEpisode(existing)
      }
      const ts = input.ts ?? now().toISOString()
      const day = input.day ?? ts.slice(0, 10)
      const importance = clamp(input.importance ?? 5, 1, 10)
      const valence = clamp(input.valence ?? 0, -1, 1)
      const embedding =
        input.embedding ??
        options.embed?.([input.summary, input.detail ?? ""].join("\n").trim())
      const inserted = db.transaction(() => {
        const row = insertEpisode.get(
          ts,
          day,
          input.kind ?? "journal",
          input.summary,
          input.detail ?? "",
          embedding === undefined ? null : encodeEmbedding(embedding),
          importance,
          valence,
          importance / 10,
          ts,
          input.workKey ?? null,
        ) as { id: number }
        bumpDay.run(day)
        return row
      })()
      return toEpisode(getEpisode.get(inserted.id) as EpisodeRow)
    },

    writeNote: (input) => {
      const at = now().toISOString()
      const current = findCurrentNote.get(input.kind, input.subject) as NoteRow | null
      if (current !== null && current.text === input.text) return toNote(current)

      const strength = clamp(input.strength ?? 0.5, 0, 1)
      const embedding = input.embedding ?? options.embed?.(input.text)
      const id = db.transaction(() => {
        if (current !== null) closeNote.run(at, at, current.id)
        const inserted = insertNote.get(
          at,
          at,
          input.kind,
          input.subject,
          input.text,
          embedding === undefined ? null : encodeEmbedding(embedding),
          strength,
          at,
          JSON.stringify(input.sourceIds ?? []),
          at,
        ) as { id: number }
        if (current !== null) insertLink.run(`note:${current.id}`, `note:${inserted.id}`, "supersedes", at)
        return inserted.id
      })()
      return toNote(getNote.get(id) as NoteRow)
    },

    rememberAbout: (entity) => {
      const notes = (notesBySubject.all(entity) as NoteRow[]).map(toNote)
      const match = toFtsQuery(entity)
      const episodes = match === null ? [] : (searchEpisodes.all(match, 10) as EpisodeRow[]).map(toEpisode)
      const links = (linksAboutSubject.all(entity, entity) as { from_id: string; to_id: string; rel: string }[]).map(
        (row) => ({ from: row.from_id, to: row.to_id, rel: row.rel }),
      )
      return {
        entity,
        current: notes.filter((note) => note.validTo === null),
        history: notes.filter((note) => note.validTo !== null),
        episodes,
        links,
      }
    },

    recall: (query, k) => {
      if (k <= 0) return []
      const candidates = gatherCandidates(query)
      const maxFused = Math.max(...candidates.map((candidate) => candidate.fused), 0)
      const at = now()
      return candidates
        .map((candidate) => {
          const age = ageInDays(candidate.lastAccess, at)
          return {
            candidate,
            score: rerankScore({
              recency: recency(age),
              importance: candidate.importance01,
              relevance: maxFused === 0 ? 0 : candidate.fused / maxFused,
              retention: retention(age, stabilityDays(candidate.importance01, candidate.accessCount)),
            }),
          }
        })
        .sort((a, b) => b.score - a.score || b.candidate.id.localeCompare(a.candidate.id))
        .slice(0, k)
        .map(({ candidate, score }) => ({
          id: candidate.id,
          type: candidate.type,
          text: candidate.text,
          score,
        }))
    },

    touch: (id) => {
      const parsed = parseMemoryId(id)
      if (parsed === null) return null
      const at = now().toISOString()
      if (parsed.type === "episode") {
        const row = touchEpisode.get(at, parsed.rowId) as EpisodeRow | null
        return row === null ? null : toEpisode(row)
      }
      if (parsed.type === "thread") {
        const row = touchThread.get(at, parsed.rowId) as ThreadRow | null
        return row === null ? null : toThread(row)
      }
      const row = touchNote.get(at, parsed.rowId) as NoteRow | null
      return row === null ? null : toNote(row)
    },

    openThread: (input) => {
      const at = now().toISOString()
      return toThread(insertThread.get(input.title, input.summary ?? "", at, at) as ThreadRow)
    },

    updateThread: (id, patch) => {
      const parsed = parseMemoryId(id)
      if (parsed === null || parsed.type !== "thread") return null
      const row = updateThreadStmt.get(
        patch.title ?? null,
        patch.summary ?? null,
        patch.status ?? null,
        now().toISOString(),
        parsed.rowId,
      ) as ThreadRow | null
      return row === null ? null : toThread(row)
    },

    openLoops: () => (openThreads.all() as ThreadRow[]).map(toThread),

    dayPage: (day) => {
      const row = getDay.get(day) as DayRow | null
      return row === null ? null : toDayPage(row)
    },

    writeDayPage: (input) => {
      const at = now().toISOString()
      writeDay.run(input.day, input.page, input.day, at)
      return toDayPage(getDay.get(input.day) as DayRow)
    },

    link: (from, to, rel) => {
      insertLink.run(from, to, rel, now().toISOString())
      return { from, to, rel }
    },

    unconsolidatedDays: () => (pendingDaysStmt.all() as { day: string }[]).map((row) => row.day),

    episodesOfDay: (day) => (episodesOfDayStmt.all(day) as EpisodeRow[]).map(toEpisode),

    dayPages: () => (allDayPagesStmt.all() as DayRow[]).map(toDayPage),

    undistilledEpisodes: (limit) =>
      limit <= 0 ? [] : (undistilledStmt.all(limit) as EpisodeRow[]).map(toEpisode),

    markDistilled: (ids) => {
      const at = now().toISOString()
      let changed = 0
      for (const id of ids) {
        const parsed = parseMemoryId(id)
        if (parsed === null || parsed.type !== "episode") continue
        changed += markDistilledStmt.run(at, parsed.rowId).changes
      }
      return changed
    },

    compressEpisode: (id, gist) => {
      const parsed = parseMemoryId(id)
      if (parsed === null || parsed.type !== "episode") return null
      const row = compressStmt.get(gist, now().toISOString(), parsed.rowId) as EpisodeRow | null
      if (row !== null) return toEpisode(row)
      // Already compressed (or never existed): hand back what is there.
      const existing = getEpisode.get(parsed.rowId) as EpisodeRow | null
      return existing === null ? null : toEpisode(existing)
    },

    archiveNote: (id) => {
      const parsed = parseMemoryId(id)
      if (parsed === null || parsed.type !== "note") return null
      const row = archiveStmt.get(now().toISOString(), parsed.rowId) as NoteRow | null
      if (row !== null) return toNote(row)
      const existing = getNote.get(parsed.rowId) as NoteRow | null
      return existing === null ? null : toNote(existing)
    },

    currentNotes: () => (currentNotesStmt.all() as NoteRow[]).map(toNote),

    fadingMemories: (limit) => {
      if (limit <= 0) return []
      const at = now()
      const fading = (
        id: MemoryId,
        type: "episode" | "note",
        text: string,
        importance01: number,
        accessCount: number,
        lastAccess: string,
        compressed: boolean,
        archived: boolean,
      ): FadingMemory => ({
        id,
        type,
        text,
        importance: importance01,
        retention: retention(ageInDays(lastAccess, at), stabilityDays(importance01, accessCount)),
        compressed,
        archived,
      })

      return [
        ...(allEpisodesStmt.all() as EpisodeRow[]).map((row) =>
          fading(
            `episode:${row.id}`,
            "episode",
            row.gist ?? row.summary,
            importanceFactor(row.importance / 10),
            row.access_count,
            row.last_access,
            row.compressed_at !== null,
            false,
          ),
        ),
        ...(liveNotesStmt.all() as NoteRow[]).map((row) =>
          fading(
            `note:${row.id}`,
            "note",
            row.text,
            importanceFactor(row.strength),
            row.access_count,
            row.last_access,
            false,
            row.archived_at !== null,
          ),
        ),
      ]
        .sort((a, b) => a.retention - b.retention || b.importance - a.importance || a.id.localeCompare(b.id))
        .slice(0, limit)
    },

    life: () => {
      const row = getLife.get() as LifeRow | null
      return row === null ? null : toLife(row)
    },

    saveLife: (record) => saveLife(record),

    enqueueInbox: (input) =>
      toInboxItem(insertInbox.get(input.item, input.source ?? "operator", now().toISOString()) as InboxRow),

    pendingInbox: (limit) =>
      (limit === undefined
        ? (pendingInboxAll.all() as InboxRow[])
        : (pendingInboxLimited.all(limit) as InboxRow[])
      ).map(toInboxItem),

    consumeInbox: (ids) => consumeInbox(ids),

    advanceLife: (step) => {
      db.transaction(() => {
        consumeInbox(step.consumed ?? [])
        saveLife(step.life)
      })()
      return step.life
    },

    drives: () => {
      const rows = readDriveRows.all() as DriveRow[]
      if (rows.length === 0) return null
      return {
        levels: Object.fromEntries(rows.map((row) => [row.name, row.level])),
        updatedAt: rows[0]!.updated_at,
      }
    },

    writeDrives: (levels) => {
      const at = now().toISOString()
      db.transaction(() => {
        clearDrives.run()
        for (const [name, level] of Object.entries(levels)) saveDrive.run(name, level, at)
      })()
      return { levels: { ...levels }, updatedAt: at }
    },

    readState: (key) => (readStateRow.get(key) as { value: string } | null)?.value ?? null,

    writeState: (key, value) => {
      saveStateRow.run(key, value, now().toISOString())
    },

    readCounter: (key) => (readCounterRow.get(key) as { value: string } | null)?.value ?? null,

    writeCounter: (key, value) => {
      saveCounterRow.run(key, value, now().toISOString())
    },

    parts: () => (allParts.all() as PartRow[]).map(toPartState),

    setPart: (partId, active, activatedAt) => {
      putPart.run(partId, active ? 1 : 0, activatedAt)
      return toPartState(getPart.get(partId) as PartRow)
    },

    close: () => db.close(),
  }
}
