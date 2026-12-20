import { encodeEmbedding, embeddingView } from "../retrieval/embedding"
import { makeRecallStore } from "../retrieval/recall"
import {
  type DayRow,
  type EpisodeHitRow,
  type EpisodeRow,
  type NoteRow,
  type ThreadRow,
  parseMemoryId,
  toDayPage,
  toEpisode,
  toFtsFallbackQuery,
  toFtsQuery,
  toNote,
  toThread,
} from "./rows"
import { closeMemoryDatabase, openMemoryDatabase } from "./schema"
import { makeStateStore } from "./state"
import { BEATS_PER_DAY } from "../../rhythm/moment"
import { clamp } from "../../../../shared/text"
import type { MaintenanceReport, Memory, MemoryOptions, Note } from "../types"

export * from "../types"
export { parseMemoryId, toFtsFallbackQuery, toFtsQuery }

/**
 * How much one touch counts toward strength, from the local beats since the
 * last access: a full gain on first use (or when no beat clock is known), then
 * a saturating share of a day, so rapid consecutive touches add almost nothing.
 */
const spacingFactor = (beat: number | null, lastAccessBeat: number | null, accessCount: number): number => {
  if (accessCount <= 0 || beat === null || lastAccessBeat === null) return 1
  const gap = Math.max(0, beat - lastAccessBeat)
  return gap / (gap + BEATS_PER_DAY)
}

/** Freed pages one maintenance pass hands back to the filesystem. */
export const VACUUM_PAGES = 1_000

/** FTS5 pages one maintenance pass merges, dropping deleted text from the index. */
export const FTS_MERGE_PAGES = 1_000

/** Legacy compressed details one maintenance pass moves into the archive. */
export const LEGACY_ARCHIVE_LIMIT = 1_000

/** Smallest waste worth a full compaction, whatever the file size. */
export const VACUUM_WASTE_MIN = 256 * 1024

/**
 * A file may carry this share of its size as reclaimable waste before one
 * full compaction pays for itself. Tying the threshold to the file keeps the
 * amortised cost of compaction constant as the archive grows.
 */
export const VACUUM_WASTE_SHARE = 8

/**
 * Every episode as readers see it: the hot row, with the raw detail joined in
 * from the cold archive when compression moved it there.
 */
const EPISODE_SELECT = `
  SELECT e.*, a.detail AS archived_detail
  FROM episodes e LEFT JOIN episode_archive a ON a.episode_id = e.id
`

export const makeMemory = (options: MemoryOptions = {}): Memory => {
  const db = openMemoryDatabase(options.filename ?? ":memory:")
  const now = options.now ?? (() => new Date())
  const embed = options.embedder?.embed ?? options.embed
  // The room's local beat, read fresh each time: it advances as life is lived.
  const localBeat = (): number | null => {
    const source = options.localBeat
    if (source === undefined) return null
    const value = typeof source === "function" ? source() : source
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null
  }
  // Every note read goes through here: a damaged row is reported and reads
  // as empty, so one bad row can never take a read down with it.
  const note = (row: NoteRow): Note => toNote(row, options.onCorrupt)

  const insertEpisode = db.prepare(`
    INSERT INTO episodes (ts, day, kind, summary, detail, embedding, importance, valence, strength, last_access, local_beat, last_access_beat, work_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `)
  const episodeByWork = db.prepare(`${EPISODE_SELECT} WHERE e.work_key = ?`)
  const getEpisode = db.prepare(`${EPISODE_SELECT} WHERE e.id = ?`)
  // Keyword recall reads only what it ranks on - never `detail`.
  const searchEpisodes = db.prepare(`
    SELECT e.id, e.summary, e.gist, e.importance, e.access_count, e.last_access, e.local_beat, e.last_access_beat
    FROM episodes_fts f JOIN episodes e ON e.id = f.rowid
    WHERE episodes_fts MATCH ?
    ORDER BY bm25(episodes_fts)
    LIMIT ?
  `)
  const insertNote = db.prepare(`
    INSERT INTO notes (created, updated, kind, subject, text, embedding, strength, valid_from, source_ids, last_access, local_beat, last_access_beat)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `)
  const getNote = db.prepare(`SELECT * FROM notes WHERE id = ?`)
  const findCurrentNote = db.prepare(`
    SELECT * FROM notes WHERE kind = ? AND subject = ? AND valid_to IS NULL ORDER BY id DESC LIMIT 1
  `)
  const closeNote = db.prepare(`UPDATE notes SET valid_to = ?, updated = ? WHERE id = ?`)
  const insertLink = db.prepare(`INSERT OR IGNORE INTO links (from_id, to_id, rel, created) VALUES (?, ?, ?, ?)`)
  const searchNotes = db.prepare(`
    SELECT n.id, n.text, n.strength, n.access_count, n.last_access, n.local_beat, n.last_access_beat
    FROM notes_fts f JOIN notes n ON n.id = f.rowid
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
  // of what is left to gain, and harder-won strength makes decay slower. The
  // gain is spaced too: a touch right after the last one adds almost nothing.
  const touchEpisode = db.prepare(`
    UPDATE episodes
    SET access_count = access_count + 1, last_access = ?, last_access_beat = ?,
        strength = strength + (1 - strength) / (2 + access_count) * ?
    WHERE id = ? RETURNING id
  `)
  const touchNote = db.prepare(`
    UPDATE notes
    SET access_count = access_count + 1, last_access = ?, last_access_beat = ?,
        strength = strength + (1 - strength) / (2 + access_count) * ?,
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
  // Writing an episode counts it into its day and extends the day's running
  // digest - both in the same transaction, so the page never misses an episode
  // and a reader never sees half of one. A day already written up is final.
  const bumpDay = db.prepare(`
    INSERT INTO days (day, episode_count) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET episode_count = episode_count + 1
  `)
  const digestDay = db.prepare(`
    UPDATE days
    SET page = CASE WHEN page IS NULL OR page = '' THEN ? ELSE page || char(10) || ? END
    WHERE day = ? AND consolidated_at IS NULL
  `)
  // The day's final page: written once, and only from the episodes it saw.
  // `through` is the last episode id the model read; if the day has grown past
  // it, the write is refused rather than closing over an episode it never saw.
  const writeDay = db.prepare(`
    INSERT INTO days (day, page, episode_count, consolidated_at)
    VALUES (?, ?, (SELECT COUNT(*) FROM episodes WHERE day = ?), ?)
    ON CONFLICT(day) DO UPDATE SET page = excluded.page,
      episode_count = excluded.episode_count, consolidated_at = excluded.consolidated_at
    WHERE days.consolidated_at IS NULL
      AND (? < 0 OR (SELECT COALESCE(MAX(id), 0) FROM episodes WHERE day = excluded.day) = ?)
  `)
  const getDay = db.prepare(`SELECT * FROM days WHERE day = ?`)
  const pendingDaysStmt = db.prepare(`
    SELECT day FROM days d
    WHERE d.consolidated_at IS NULL
      AND EXISTS (SELECT 1 FROM episodes e WHERE e.day = d.day)
    ORDER BY d.day
  `)
  const episodesOfDayStmt = db.prepare(`${EPISODE_SELECT} WHERE e.day = ? ORDER BY e.id`)
  const allDayPagesStmt = db.prepare(`SELECT * FROM days WHERE consolidated_at IS NOT NULL ORDER BY day`)
  const undistilledStmt = db.prepare(`${EPISODE_SELECT} WHERE e.distilled_at IS NULL ORDER BY e.id LIMIT ?`)
  const markDistilledStmt = db.prepare(
    `UPDATE episodes SET distilled_at = ? WHERE id = ? AND distilled_at IS NULL`,
  )
  // Compressing sets the gist and moves the raw detail out of the hot row: the
  // archive keeps it readable by id, and the embedding (which recall can no
  // longer use) is dropped outright.
  const archiveEpisodeStmt = db.prepare(`
    INSERT INTO episode_archive (episode_id, detail, archived_at)
    SELECT id, detail, ? FROM episodes WHERE id = ? AND compressed_at IS NULL
    ON CONFLICT(episode_id) DO NOTHING
  `)
  const compressStmt = db.prepare(`
    UPDATE episodes SET gist = ?, compressed_at = ?, detail = '', embedding = NULL
    WHERE id = ? AND compressed_at IS NULL RETURNING id
  `)
  const archiveStmt = db.prepare(`
    UPDATE notes SET archived_at = ? WHERE id = ? AND archived_at IS NULL RETURNING *
  `)
  const currentNotesStmt = db.prepare(
    `SELECT * FROM notes WHERE valid_to IS NULL AND archived_at IS NULL ORDER BY id`,
  )
  // Only the bytes a semantic pass compares: no row is decoded just to be read.
  const currentNoteVectorsStmt = db.prepare(
    `SELECT id, embedding FROM notes WHERE embedding IS NOT NULL AND valid_to IS NULL AND archived_at IS NULL ORDER BY id`,
  )
  const recentNotesStmt = db.prepare(
    `SELECT * FROM notes WHERE valid_to IS NULL AND archived_at IS NULL ORDER BY id DESC LIMIT ?`,
  )
  // Candidate pairs for linking: the newest notes first, and never a pair that
  // already holds a link in either direction or of any relation.
  const unlinkedNotePairsStmt = db.prepare(`
    WITH recent AS (
      SELECT id FROM notes WHERE valid_to IS NULL AND archived_at IS NULL ORDER BY id DESC LIMIT ?
    )
    SELECT 'note:' || a.id AS from_id, 'note:' || b.id AS to_id
    FROM recent a JOIN recent b ON a.id < b.id
    WHERE NOT EXISTS (
      SELECT 1 FROM links l
      WHERE (l.from_id = 'note:' || a.id AND l.to_id = 'note:' || b.id)
         OR (l.from_id = 'note:' || b.id AND l.to_id = 'note:' || a.id)
    )
    ORDER BY b.id DESC, a.id DESC
  `)
  const recentEpisodesStmt = db.prepare(`${EPISODE_SELECT} ORDER BY e.id DESC LIMIT ?`)
  const activeContradictionsStmt = db.prepare(`
    SELECT from_id, to_id FROM links
    WHERE rel = 'contradicts'
    ORDER BY created DESC, from_id, to_id
  `)

  // --- Housekeeping: forget what expired, shed what recall can't reach,
  // complete the archive move, then give the file back its free pages. ---
  const legacyCompressedDetail = db.prepare(`
    SELECT id, detail FROM episodes WHERE compressed_at IS NOT NULL AND detail <> '' LIMIT ?
  `)
  const archiveLegacyDetail = db.prepare(`
    INSERT OR IGNORE INTO episode_archive (episode_id, detail, archived_at) VALUES (?, ?, ?)
  `)
  const clearLegacyDetail = db.prepare(`UPDATE episodes SET detail = '', embedding = NULL WHERE id = ?`)
  const pruneInboxStmt = db.prepare(`DELETE FROM inbox WHERE consumed_at IS NOT NULL AND consumed_at < ?`)
  const pruneChatStmt = db.prepare(`DELETE FROM chat_messages WHERE ts < ?`)
  const dropEpisodeEmbeddings = db.prepare(
    `UPDATE episodes SET embedding = NULL WHERE embedding IS NOT NULL AND compressed_at IS NOT NULL`,
  )
  const dropNoteEmbeddings = db.prepare(`
    UPDATE notes SET embedding = NULL
    WHERE embedding IS NOT NULL AND (valid_to IS NOT NULL OR archived_at IS NOT NULL)
  `)
  const checkpointStmt = db.prepare(`PRAGMA wal_checkpoint(TRUNCATE)`)
  const autoVacuumStmt = db.prepare(`PRAGMA auto_vacuum`)
  const freelistStmt = db.prepare(`PRAGMA freelist_count`)
  const pageCountStmt = db.prepare(`PRAGMA page_count`)
  const pageSizeStmt = db.prepare(`PRAGMA page_size`)
  // A merge folds FTS segments together and drops the entries deletions left
  // behind; bounded, so one pass never rewrites the whole index.
  const mergeFtsStmt = db.prepare(
    `INSERT INTO episodes_fts(episodes_fts, rank) VALUES('merge', ${FTS_MERGE_PAGES})`,
  )
  const hotStatsStmt = db.prepare(`
    SELECT COALESCE(SUM(pgsize), 0) AS allocated, COALESCE(SUM(payload), 0) AS payload
    FROM dbstat WHERE name NOT LIKE 'episode_archive%'
  `)
  const hotBytesStmt = db.prepare(`
    SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name NOT LIKE 'episode_archive%'
  `)
  const archiveBytesStmt = db.prepare(`
    SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name LIKE 'episode_archive%'
  `)

  /**
   * Finish the archive move for episodes compressed before it existed,
   * bounded so one huge old room cannot stall the night.
   */
  const archiveLegacyDetails = (at: string): number =>
    db.transaction(() => {
      const rows = legacyCompressedDetail.all(LEGACY_ARCHIVE_LIMIT) as { id: number; detail: string }[]
      for (const row of rows) {
        archiveLegacyDetail.run(row.id, row.detail, at)
        clearLegacyDetail.run(row.id)
      }
      return rows.length
    })()

  /** Forget what aged out of the retention window and shed what recall can no longer reach. */
  const prune = (before: string): { inbox: number; chat: number; embeddings: number } => ({
    inbox: pruneInboxStmt.run(before).changes,
    chat: pruneChatStmt.run(before).changes,
    embeddings: dropEpisodeEmbeddings.run().changes + dropNoteEmbeddings.run().changes,
  })

  /**
   * Fold the search index's leftover segments and the write-ahead log back
   * into the file. Deleted rows leave their words in the index until its
   * segments are merged, so that comes first. A reader holding an old
   * snapshot can make the checkpoint busy; the next pass will get it -
   * nothing here is worth blocking a night over.
   */
  const foldIndex = (): void => {
    mergeFtsStmt.run()
    checkpointStmt.get()
  }

  /**
   * Give free pages back: convert a file from before incremental auto-vacuum
   * once, but only when there is something to reclaim, and otherwise vacuum
   * incrementally. Returns whether the conversion compacted the file already.
   */
  const reclaimPages = (): boolean => {
    const free = (freelistStmt.get() as { freelist_count: number }).freelist_count
    const autoVacuum = (autoVacuumStmt.get() as { auto_vacuum: number }).auto_vacuum
    if (autoVacuum === 2) {
      db.run(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`)
      return false
    }
    if (free === 0) return false
    db.run("PRAGMA auto_vacuum = INCREMENTAL")
    db.run("VACUUM")
    return true
  }

  /**
   * Incremental vacuum only returns whole free pages at the end of the file.
   * When a hot row shrinks in place (detail moved out, embedding dropped) its
   * page stays allocated, half empty, and nothing short of a compaction can
   * give that space back. Do it once the waste is a real share of the file,
   * never for a few scattered pages.
   */
  const compactIfWasteful = (alreadyCompacted: boolean): void => {
    const stats = hotStatsStmt.get() as { allocated: number; payload: number }
    const waste = stats.allocated - stats.payload
    const fileBytes =
      (pageCountStmt.get() as { page_count: number }).page_count *
      (pageSizeStmt.get() as { page_size: number }).page_size
    if (alreadyCompacted || waste <= Math.max(VACUUM_WASTE_MIN, fileBytes / VACUUM_WASTE_SHARE)) return
    db.run("VACUUM")
    checkpointStmt.get()
  }

  /** What the live tables and the cold archive occupy. */
  const footprint = (): { hotBytes: number; archiveBytes: number } => ({
    hotBytes: (hotBytesStmt.get() as { bytes: number }).bytes,
    archiveBytes: (archiveBytesStmt.get() as { bytes: number }).bytes,
  })

  /** One housekeeping pass: forget, archive, fold, reclaim, then report. */
  const maintain = (before: string): MaintenanceReport => {
    const at = now().toISOString()
    const detailsArchived = archiveLegacyDetails(at)
    const pruned = prune(before)
    foldIndex()
    compactIfWasteful(reclaimPages())
    return {
      inboxPruned: pruned.inbox,
      chatPruned: pruned.chat,
      embeddingsDropped: pruned.embeddings,
      detailsArchived,
      ...footprint(),
    }
  }

  const recallStore = makeRecallStore({ db, now, localBeat, embed, searchEpisodes, searchNotes })
  const stateStore = makeStateStore(db, now)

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
        embed?.([input.summary, input.detail ?? ""].join("\n").trim())
      const beat = localBeat()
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
          beat,
          beat,
          input.workKey ?? null,
        ) as { id: number }
        bumpDay.run(day)
        digestDay.run(`- ${input.summary}`, `- ${input.summary}`, day)
        return row
      })()
      return toEpisode(getEpisode.get(inserted.id) as EpisodeRow)
    },

    writeNote: (input) => {
      const at = now().toISOString()
      const beat = localBeat()
      const current = findCurrentNote.get(input.kind, input.subject) as NoteRow | null
      if (current !== null && current.text === input.text) return note(current)

      const strength = clamp(input.strength ?? 0.5, 0, 1)
      const embedding = input.embedding ?? embed?.(input.text)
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
          beat,
          beat,
        ) as { id: number }
        if (current !== null) insertLink.run(`note:${current.id}`, `note:${inserted.id}`, "supersedes", at)
        return inserted.id
      })()
      return note(getNote.get(id) as NoteRow)
    },

    rememberAbout: (entity) => {
      const notes = (notesBySubject.all(entity) as NoteRow[]).map(note)
      const match = toFtsQuery(entity)
      // The keyword search returns ids and rank only; the full episode is read by id.
      const episodes =
        match === null
          ? []
          : (searchEpisodes.all(match, 10) as EpisodeHitRow[])
              .map((hit) => getEpisode.get(hit.id) as EpisodeRow | null)
              .filter((row): row is EpisodeRow => row !== null)
              .map(toEpisode)
      const links = (linksAboutSubject.all(entity, entity) as { from_id: string; to_id: string; rel: string }[]).map(
        (row) => ({ from: row.from_id, to: row.to_id, rel: row.rel }),
      )
      return {
        entity,
        current: notes.filter((note) => note.validTo === null && note.archivedAt === null),
        history: notes.filter((note) => note.validTo !== null || note.archivedAt !== null),
        episodes,
        links,
      }
    },

    recall: recallStore.recall,
    fadingMemories: recallStore.fadingMemories,

    touch: (id) => {
      const parsed = parseMemoryId(id)
      if (parsed === null) return null
      const at = now().toISOString()
      const beat = localBeat()
      if (parsed.type === "episode") {
        const existing = getEpisode.get(parsed.rowId) as EpisodeRow | null
        if (existing === null) return null
        const spacing = spacingFactor(beat, existing.last_access_beat, existing.access_count)
        const touched = touchEpisode.get(at, beat, spacing, parsed.rowId) as { id: number } | null
        return touched === null ? null : toEpisode(getEpisode.get(touched.id) as EpisodeRow)
      }
      if (parsed.type === "thread") {
        const row = touchThread.get(at, parsed.rowId) as ThreadRow | null
        return row === null ? null : toThread(row)
      }
      const existing = getNote.get(parsed.rowId) as NoteRow | null
      if (existing === null) return null
      const spacing = spacingFactor(beat, existing.last_access_beat, existing.access_count)
      return note(touchNote.get(at, beat, spacing, parsed.rowId) as NoteRow)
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
      const through = input.through === undefined ? null : parseMemoryId(input.through)
      const rowId = through !== null && through.type === "episode" ? through.rowId : -1
      writeDay.run(input.day, input.page, input.day, at, rowId, rowId)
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
      const at = now().toISOString()
      // The gist and the archive move land together: a crash can never lose
      // the detail or leave a compressed row without its gist.
      db.transaction(() => {
        archiveEpisodeStmt.run(at, parsed.rowId)
        compressStmt.get(gist, at, parsed.rowId)
      })()
      const existing = getEpisode.get(parsed.rowId) as EpisodeRow | null
      return existing === null ? null : toEpisode(existing)
    },

    archiveNote: (id) => {
      const parsed = parseMemoryId(id)
      if (parsed === null || parsed.type !== "note") return null
      const row = archiveStmt.get(now().toISOString(), parsed.rowId) as NoteRow | null
      if (row !== null) return note(row)
      const existing = getNote.get(parsed.rowId) as NoteRow | null
      return existing === null ? null : note(existing)
    },

    currentNotes: () => (currentNotesStmt.all() as NoteRow[]).map(note),

    currentNoteVectors: () =>
      (currentNoteVectorsStmt.all() as { id: number; embedding: Uint8Array }[]).map((row) => ({
        id: `note:${row.id}`,
        embedding: embeddingView(row.embedding),
      })),

    recentNotes: (limit) =>
      limit <= 0 ? [] : (recentNotesStmt.all(limit) as NoteRow[]).map(note),

    unlinkedNotePairs: (noteLimit) =>
      noteLimit <= 0
        ? []
        : (unlinkedNotePairsStmt.all(noteLimit) as { from_id: string; to_id: string }[]).map((row) => ({
            from: row.from_id,
            to: row.to_id,
          })),

    contradictions: (limit = 3) => {
      if (limit <= 0) return []
      const rows = activeContradictionsStmt.all() as { from_id: string; to_id: string }[]
      const active: { from: Note; to: Note }[] = []
      for (const row of rows) {
        if (active.length >= limit) break
        const fromId = parseMemoryId(row.from_id)
        const toId = parseMemoryId(row.to_id)
        if (fromId?.type !== "note" || toId?.type !== "note") continue
        const from = getNote.get(fromId.rowId) as NoteRow | null
        const to = getNote.get(toId.rowId) as NoteRow | null
        if (
          from === null ||
          to === null ||
          from.valid_to !== null ||
          from.archived_at !== null ||
          to.valid_to !== null ||
          to.archived_at !== null
        ) {
          continue
        }
        active.push({ from: note(from), to: note(to) })
      }
      return active
    },

    recentEpisodes: (limit = 5) =>
      limit <= 0 ? [] : (recentEpisodesStmt.all(limit) as EpisodeRow[]).map(toEpisode),

    ...stateStore,

    maintain,

    // One durable step around any group of writes; bun:sqlite nests inner
    // groups as savepoints, so a commit may call advanceLife inside it.
    transaction: <A>(body: () => A): A => db.transaction(body)(),

    // Fold the write-ahead log back into the database file after a write
    // burst. PASSIVE never blocks a reader or writer: it checkpoints what it
    // can and leaves the rest for the next opportunity.
    checkpoint: () => {
      db.run("PRAGMA wal_checkpoint(PASSIVE)")
    },

    close: () => closeMemoryDatabase(db),
  }
}
