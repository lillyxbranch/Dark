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
  /** 1..10, how much this experience mattered. */
  readonly importance?: number
  /** -1..1, how it felt. */
  readonly valence?: number
  readonly embedding?: readonly number[]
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
  readonly sourceIds: readonly MemoryId[]
}

export interface Link {
  readonly from: MemoryId
  readonly to: MemoryId
  readonly rel: string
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
  readonly rememberAbout: (entity: string) => EntityMemory
  readonly recall: (query: string, k: number) => readonly RecallHit[]
  readonly close: () => void
}

interface EpisodeRow {
  readonly id: number
  readonly ts: string
  readonly day: string
  readonly kind: string
  readonly summary: string
  readonly detail: string
  readonly importance: number
  readonly valence: number
  readonly strength: number
  readonly access_count: number
  readonly last_access: string
}

interface NoteRow {
  readonly id: number
  readonly created: string
  readonly updated: string
  readonly kind: NoteKind
  readonly subject: string
  readonly text: string
  readonly strength: number
  readonly valid_from: string
  readonly valid_to: string | null
  readonly source_ids: string
  readonly access_count: number
  readonly last_access: string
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
  sourceIds: JSON.parse(row.source_ids) as MemoryId[],
})

/** Turn free text into a safe FTS5 MATCH expression (any term may match). */
export const toFtsQuery = (query: string): string | null => {
  const terms = query.match(/[\p{L}\p{N}_]+/gu)
  if (terms === null || terms.length === 0) return null
  return terms.map((term) => `"${term}"`).join(" OR ")
}

export const makeMemory = (options: MemoryOptions = {}): Memory => {
  const db = openMemoryDatabase(options.filename ?? ":memory:")
  const now = options.now ?? (() => new Date())

  const insertEpisode = db.prepare(`
    INSERT INTO episodes (ts, day, kind, summary, detail, importance, valence, strength, last_access)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `)
  const getEpisode = db.prepare(`SELECT * FROM episodes WHERE id = ?`)
  const searchEpisodes = db.prepare(`
    SELECT e.* FROM episodes_fts f JOIN episodes e ON e.id = f.rowid
    WHERE episodes_fts MATCH ?
    ORDER BY bm25(episodes_fts)
    LIMIT ?
  `)
  const insertNote = db.prepare(`
    INSERT INTO notes (created, updated, kind, subject, text, strength, valid_from, source_ids, last_access)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    WHERE notes_fts MATCH ? AND n.valid_to IS NULL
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

  /** Gather every candidate any retrieval method found, fused with RRF. */
  const gatherCandidates = (query: string): Candidate[] => {
    const match = toFtsQuery(query)
    if (match === null) return []

    const candidates = new Map<MemoryId, Candidate>()
    const add = (id: MemoryId, rank: number, make: () => Omit<Candidate, "id" | "fused">): void => {
      const prior = candidates.get(id)
      const fused = reciprocalRank(rank) + (prior?.fused ?? 0)
      candidates.set(id, { ...(prior ?? make()), id, fused })
    }

    const episodeHits = searchEpisodes.all(match, CANDIDATE_LIMIT) as EpisodeRow[]
    episodeHits.forEach((row, index) =>
      add(`episode:${row.id}`, index + 1, () => ({
        type: "episode",
        text: row.summary,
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

    return [...candidates.values()]
  }

  return {
    writeEpisode: (input) => {
      const ts = input.ts ?? now().toISOString()
      const importance = clamp(input.importance ?? 5, 1, 10)
      const valence = clamp(input.valence ?? 0, -1, 1)
      const inserted = insertEpisode.get(
        ts,
        ts.slice(0, 10),
        input.kind ?? "journal",
        input.summary,
        input.detail ?? "",
        importance,
        valence,
        importance / 10,
        ts,
      ) as { id: number }
      return toEpisode(getEpisode.get(inserted.id) as EpisodeRow)
    },

    writeNote: (input) => {
      const at = now().toISOString()
      const current = findCurrentNote.get(input.kind, input.subject) as NoteRow | null
      if (current !== null && current.text === input.text) return toNote(current)

      const strength = clamp(input.strength ?? 0.5, 0, 1)
      const id = db.transaction(() => {
        if (current !== null) closeNote.run(at, at, current.id)
        const inserted = insertNote.get(
          at,
          at,
          input.kind,
          input.subject,
          input.text,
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

    close: () => db.close(),
  }
}
