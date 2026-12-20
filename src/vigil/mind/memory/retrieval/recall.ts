import type { Database, Statement } from "bun:sqlite"
import { BEATS_PER_DAY } from "../../rhythm/moment"
import { type EmbeddableRow, type EpisodeHitRow, type NoteHitRow, toFtsFallbackQuery, toFtsQuery } from "../store/rows"
import type { FadingMemory, MemoryId, RecallHit } from "../types"
import { cosineSimilarityBlob } from "./embedding"
import { recallPool } from "./pool"
import {
  ageInDays,
  importanceFactor,
  recency,
  reciprocalRank,
  rerankScore,
  retention,
  stabilityDays,
  STABILITY_BASE_DAYS,
  wallAgeInDays,
} from "./ranking"
import { STOPWORDS, wordsOf } from "../../../../shared/text"

/** How many rows each retrieval method contributes before reranking. */
const CANDIDATE_LIMIT = 50

/** How many cue embeddings are kept: a deterministic cue is embedded once each. */
const CUE_CACHE_LIMIT = 64

interface Candidate {
  readonly id: MemoryId
  readonly type: "episode" | "note"
  readonly text: string
  /** When the memory was last lived or accessed, for recency and retention. */
  readonly lastAccess: string
  /** The local beat of that access; null for rows from before beats. */
  readonly lastAccessBeat: number | null
  readonly importance01: number
  readonly accessCount: number
  readonly fused: number
}

export interface RecallStoreDeps {
  readonly db: Database
  readonly now: () => Date
  /** The room's current local beat, when one is known. */
  readonly localBeat?: () => number | null
  readonly embed?: (text: string) => readonly number[]
  readonly searchEpisodes: Statement
  readonly searchNotes: Statement
}

interface VectorMatch {
  readonly id: number
  readonly similarity: number
}

/** Whether `a` outranks `b`: closer first, then the smaller id. */
const outranks = (a: VectorMatch, b: VectorMatch): boolean =>
  a.similarity > b.similarity || (a.similarity === b.similarity && a.id < b.id)

/**
 * The best `limit` rows by cosine similarity to the query.
 *
 * Embeddings are compared where they are stored - no BLOB is decoded - and
 * only the matches that can still make the cut are kept, never every row.
 */
const topMatches = (statement: Statement, query: readonly number[], limit: number): readonly number[] => {
  const best: VectorMatch[] = []
  for (const row of statement.iterate() as IterableIterator<EmbeddableRow>) {
    if (row.embedding === null) continue
    // Vectors from another embedder live in a different space: a changed
    // backend must not be compared by matching prefix.
    if (row.embedding.byteLength !== query.length * Float32Array.BYTES_PER_ELEMENT) continue
    const match = { id: row.id, similarity: cosineSimilarityBlob(query, row.embedding) }
    if (match.similarity <= 0) continue
    const worst = best[best.length - 1]
    if (worst !== undefined && best.length === limit && !outranks(match, worst)) continue
    let at = best.length
    while (at > 0 && outranks(match, best[at - 1] as VectorMatch)) at -= 1
    best.splice(at, 0, match)
    if (best.length > limit) best.pop()
  }
  return best.map((match) => match.id)
}

/**
 * The fading scan, ordered and limited by SQLite.
 *
 * Retention is `exp(-age / stability)`, strictly decreasing, so the most faded
 * memory sorts by `age / stability` descending. `age_days` mirrors `ageOf`:
 * local beats when both ends carry one, wall-clock days otherwise. The
 * denominator mirrors `stabilityDays`, with its constants interpolated so they
 * cannot drift from ranking.ts.
 */
const FADING_SQL = `
  SELECT type, id, text, importance, access_count, age_days, compressed, archived
  FROM (
    SELECT 'episode' AS type, e.id AS id,
           COALESCE(e.gist, e.summary) AS text,
           MIN(1.0, MAX(0.0, e.importance / 10.0)) AS importance,
           e.access_count AS access_count,
           CASE
             WHEN ?1 IS NOT NULL AND COALESCE(e.last_access_beat, e.local_beat) IS NOT NULL
               THEN MAX(0.0, (?1 - COALESCE(e.last_access_beat, e.local_beat)) * 1.0 / ${BEATS_PER_DAY})
             ELSE MAX(0.0, julianday(?2) - julianday(e.last_access))
           END AS age_days,
           e.compressed_at IS NOT NULL AS compressed,
           0 AS archived
    FROM episodes e
    UNION ALL
    SELECT 'note', n.id, n.text,
           MIN(1.0, MAX(0.0, n.strength)),
           n.access_count,
           CASE
             WHEN ?1 IS NOT NULL AND COALESCE(n.last_access_beat, n.local_beat) IS NOT NULL
               THEN MAX(0.0, (?1 - COALESCE(n.last_access_beat, n.local_beat)) * 1.0 / ${BEATS_PER_DAY})
             ELSE MAX(0.0, julianday(?2) - julianday(n.last_access))
           END,
           0, n.archived_at IS NOT NULL
    FROM notes n WHERE n.valid_to IS NULL
  )
  ORDER BY age_days / ((0.5 + importance) * ${STABILITY_BASE_DAYS} * (1 + MAX(0, access_count))) DESC,
           importance DESC, type || ':' || id ASC
  LIMIT ?3
`

interface FadingRow {
  readonly type: "episode" | "note"
  readonly id: number
  readonly text: string
  readonly importance: number
  readonly access_count: number
  readonly age_days: number
  readonly compressed: number
  readonly archived: number
}

export const makeRecallStore = (deps: RecallStoreDeps) => {
  const { db, now, embed, searchEpisodes, searchNotes } = deps
  const beatNow = (): number | null => deps.localBeat?.() ?? null
  /**
   * A memory's age in days: its beats when both ends are known, otherwise an
   * estimate from the wall clock (rows written before memory had beats).
   */
  const ageOf = (lastAccess: string, lastAccessBeat: number | null, at: Date, beat: number | null): number =>
    lastAccessBeat !== null && beat !== null ? ageInDays(lastAccessBeat, beat) : wallAgeInDays(lastAccess, at)

  // Only what the scan needs: the id and the bytes it compares in place.
  const embeddableEpisodes = db.prepare(`SELECT id, embedding FROM episodes WHERE embedding IS NOT NULL`)
  const embeddableNotes = db.prepare(
    `SELECT id, embedding FROM notes WHERE embedding IS NOT NULL AND valid_to IS NULL AND archived_at IS NULL`,
  )
  // What a vector match shows: the columns it ranks and recalls by, never detail.
  const episodeById = db.prepare(`
    SELECT id, summary, gist, importance, access_count, last_access, local_beat, last_access_beat
    FROM episodes WHERE id = ?
  `)
  const noteById = db.prepare(`
    SELECT id, text, strength, access_count, last_access, local_beat, last_access_beat
    FROM notes WHERE id = ?
  `)
  const fadingStmt = db.prepare(FADING_SQL)

  const cueEmbeddings = new Map<string, readonly number[]>()
  /** Embed a cue once; the same text always embeds the same way. */
  const embedCue = (cue: string): readonly number[] | undefined => {
    if (embed === undefined) return undefined
    const known = cueEmbeddings.get(cue)
    if (known !== undefined) return known
    const vector = embed(cue)
    if (cueEmbeddings.size >= CUE_CACHE_LIMIT) {
      const oldest = cueEmbeddings.keys().next().value
      if (oldest !== undefined) cueEmbeddings.delete(oldest)
    }
    cueEmbeddings.set(cue, vector)
    return vector
  }

  const episodeCandidate = (row: EpisodeHitRow): Omit<Candidate, "id" | "fused"> => ({
    type: "episode",
    text: row.gist ?? row.summary,
    lastAccess: row.last_access,
    lastAccessBeat: row.last_access_beat ?? row.local_beat,
    importance01: importanceFactor(row.importance / 10),
    accessCount: row.access_count,
  })
  const noteCandidate = (row: NoteHitRow): Omit<Candidate, "id" | "fused"> => ({
    type: "note",
    text: row.text,
    lastAccess: row.last_access,
    lastAccessBeat: row.last_access_beat ?? row.local_beat,
    importance01: importanceFactor(row.strength),
    accessCount: row.access_count,
  })

  /** Gather every candidate any retrieval method found, fused with RRF. */
  const gatherCandidates = (query: string): Candidate[] => {
    const candidates = new Map<MemoryId, Candidate>()
    const add = (id: MemoryId, rank: number, make: () => Omit<Candidate, "id" | "fused">): void => {
      const prior = candidates.get(id)
      const fused = reciprocalRank(rank) + (prior?.fused ?? 0)
      candidates.set(id, { ...(prior ?? make()), id, fused })
    }

    const words = wordsOf(query)
    // A query with no non-stopword says nothing about what to look for:
    // neither keywords nor a vector of it should surface memories. Short
    // words are different - useless to FTS, still meaningful to a dense
    // embedder - so they only drop out of the keyword path.
    if (!words.some((word) => !STOPWORDS.has(word))) return []
    const match = toFtsQuery(query)
    const addKeywordMatches = (expression: string): number => {
      const episodeHits = searchEpisodes.all(expression, CANDIDATE_LIMIT) as EpisodeHitRow[]
      episodeHits.forEach((row, index) => add(`episode:${row.id}`, index + 1, () => episodeCandidate(row)))

      const noteHits = searchNotes.all(expression, CANDIDATE_LIMIT) as NoteHitRow[]
      noteHits.forEach((row, index) => add(`note:${row.id}`, index + 1, () => noteCandidate(row)))
      return episodeHits.length + noteHits.length
    }

    // Precision first: every term. Only when nothing has all of them do we
    // widen to any term, so a loose query never outranks an exact one.
    if (match !== null && addKeywordMatches(match) === 0) {
      const fallback = toFtsFallbackQuery(query)
      if (fallback !== null && fallback !== match) addKeywordMatches(fallback)
    }

    // Vector easiness: no ANN index in v0.1, so rank every embedded memory -
    // but read each embedding where it lives and describe only the survivors.
    const queryEmbedding = embedCue(query)
    if (queryEmbedding !== undefined) {
      topMatches(embeddableEpisodes, queryEmbedding, CANDIDATE_LIMIT).forEach((rowId, index) =>
        add(`episode:${rowId}`, index + 1, () => episodeCandidate(episodeById.get(rowId) as EpisodeHitRow)),
      )
      topMatches(embeddableNotes, queryEmbedding, CANDIDATE_LIMIT).forEach((rowId, index) =>
        add(`note:${rowId}`, index + 1, () => noteCandidate(noteById.get(rowId) as NoteHitRow)),
      )
    }

    return [...candidates.values()]
  }

  /** Rerank what the retrieval methods found and keep the k most felt. */
  const rank = (candidates: readonly Candidate[], k: number): readonly RecallHit[] => {
    if (k <= 0) return []
    const maxFused = Math.max(...candidates.map((candidate) => candidate.fused), 0)
    const at = now()
    const beat = beatNow()
    return candidates
      .map((candidate) => {
        const age = ageOf(candidate.lastAccess, candidate.lastAccessBeat, at, beat)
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
  }

  return {
    /**
     * Recall against one query, or against many cues at once: each cue is
     * searched on its own and the hits are shared fairly, round-robin, so one
     * cue cannot crowd the others out.
     */
    recall: (query: string | readonly string[], k: number): readonly RecallHit[] =>
      typeof query === "string"
        ? rank(gatherCandidates(query), k)
        : recallPool(query, k, k, (cue, perCue) => rank(gatherCandidates(cue), perCue)),

    fadingMemories: (limit: number): readonly FadingMemory[] => {
      if (limit <= 0) return []
      const at = now()
      const rows = fadingStmt.all(beatNow(), at.toISOString(), limit) as FadingRow[]
      return rows.map((row) => ({
        id: `${row.type}:${row.id}`,
        type: row.type,
        text: row.text,
        importance: row.importance,
        retention: retention(row.age_days, stabilityDays(row.importance, row.access_count)),
        compressed: row.compressed === 1,
        archived: row.archived === 1,
      }))
    },
  }
}
