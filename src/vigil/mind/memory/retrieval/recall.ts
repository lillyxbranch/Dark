import type { Database, Statement } from "bun:sqlite"
import { cosineSimilarity, decodeEmbedding } from "./embedding"
import {
  ageInDays,
  importanceFactor,
  recency,
  reciprocalRank,
  rerankScore,
  retention,
  stabilityDays,
  wallAgeInDays,
} from "./ranking"
import { type EpisodeRow, type NoteRow, toFtsFallbackQuery, toFtsQuery } from "../store/rows"
import type { FadingMemory, MemoryId, RecallHit } from "../types"
import { STOPWORDS, wordsOf } from "../../../../shared/text"

/** How many rows each retrieval method contributes before reranking. */
const CANDIDATE_LIMIT = 50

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

export const makeRecallStore = (deps: RecallStoreDeps) => {
  const { db, now, embed, searchEpisodes, searchNotes } = deps
  const beatNow = (): number | null => deps.localBeat?.() ?? null
  /**
   * A memory's age in days: its beats when both ends are known, otherwise an
   * estimate from the wall clock (rows written before memory had beats).
   */
  const ageOf = (lastAccess: string, lastAccessBeat: number | null, at: Date, beat: number | null): number =>
    lastAccessBeat !== null && beat !== null ? ageInDays(lastAccessBeat, beat) : wallAgeInDays(lastAccess, at)
  const allEpisodesStmt = db.prepare(`SELECT * FROM episodes ORDER BY id`)
  const liveNotesStmt = db.prepare(`SELECT * FROM notes WHERE valid_to IS NULL ORDER BY id`)
  const embeddableEpisodes = db.prepare(`SELECT * FROM episodes WHERE embedding IS NOT NULL`)
  const embeddableNotes = db.prepare(
    `SELECT * FROM notes WHERE embedding IS NOT NULL AND valid_to IS NULL AND archived_at IS NULL`,
  )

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
      let found = 0
      const episodeHits = searchEpisodes.all(expression, CANDIDATE_LIMIT) as EpisodeRow[]
      episodeHits.forEach((row, index) =>
        add(`episode:${row.id}`, index + 1, () => ({
          type: "episode",
          text: row.gist ?? row.summary,
          lastAccess: row.last_access,
          lastAccessBeat: row.last_access_beat ?? row.local_beat,
          importance01: importanceFactor(row.importance / 10),
          accessCount: row.access_count,
        })),
      )
      found += episodeHits.length

      const noteHits = searchNotes.all(expression, CANDIDATE_LIMIT) as NoteRow[]
      noteHits.forEach((row, index) =>
        add(`note:${row.id}`, index + 1, () => ({
          type: "note",
          text: row.text,
          lastAccess: row.last_access,
          lastAccessBeat: row.last_access_beat ?? row.local_beat,
          importance01: importanceFactor(row.strength),
          accessCount: row.access_count,
        })),
      )
      found += noteHits.length
      return found
    }

    // Precision first: every term. Only when nothing has all of them do we
    // widen to any term, so a loose query never outranks an exact one.
    if (match !== null && addKeywordMatches(match) === 0) {
      const fallback = toFtsFallbackQuery(query)
      if (fallback !== null && fallback !== match) addKeywordMatches(fallback)
    }

    // Vector easiness: no ANN index in v0.1, so rank every embedded memory.
    const queryEmbedding = embed?.(query)
    if (queryEmbedding !== undefined) {
      const fuseVectors = <Row extends { readonly embedding: Uint8Array | null }>(
        rows: readonly Row[],
        describe: (row: Row) => { readonly id: MemoryId; readonly make: () => Omit<Candidate, "id" | "fused"> },
      ): void => {
        rows
          .map((row) => {
            const stored = decodeEmbedding(row.embedding as Uint8Array)
            // Vectors from another embedder live in a different space: a
            // changed backend must not be compared by matching prefix.
            const similarity =
              stored.length === queryEmbedding.length ? cosineSimilarity(queryEmbedding, stored) : 0
            return { ...describe(row), similarity }
          })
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
          lastAccessBeat: row.last_access_beat ?? row.local_beat,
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
          lastAccessBeat: row.last_access_beat ?? row.local_beat,
          importance01: importanceFactor(row.strength),
          accessCount: row.access_count,
        }),
      }))
    }

    return [...candidates.values()]
  }

  return {
    recall: (query: string, k: number): readonly RecallHit[] => {
      if (k <= 0) return []
      const candidates = gatherCandidates(query)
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
    },

    fadingMemories: (limit: number): readonly FadingMemory[] => {
      if (limit <= 0) return []
      const at = now()
      const beat = beatNow()
      const fading = (
        id: MemoryId,
        type: "episode" | "note",
        text: string,
        importance01: number,
        accessCount: number,
        lastAccess: string,
        lastAccessBeat: number | null,
        compressed: boolean,
        archived: boolean,
      ): FadingMemory => ({
        id,
        type,
        text,
        importance: importance01,
        retention: retention(ageOf(lastAccess, lastAccessBeat, at, beat), stabilityDays(importance01, accessCount)),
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
            row.last_access_beat ?? row.local_beat,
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
            row.last_access_beat ?? row.local_beat,
            false,
            row.archived_at !== null,
          ),
        ),
      ]
        .sort((a, b) => a.retention - b.retention || b.importance - a.importance || a.id.localeCompare(b.id))
        .slice(0, limit)
    },
  }
}
