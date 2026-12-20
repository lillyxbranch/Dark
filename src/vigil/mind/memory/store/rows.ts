import { parseJson } from "../../../../shared/read"
import { termsOf } from "../../../../shared/text"
import type {
  DayPage,
  Episode,
  InboxItem,
  LifeRecord,
  MemoryId,
  Note,
  NoteKind,
  PartState,
  Thread,
  ThreadStatus,
} from "../types"

export interface EpisodeRow {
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
  /** The room's local beat this episode was written at; null before v14. */
  readonly local_beat: number | null
  /** The local beat it was last touched at; null before v14. */
  readonly last_access_beat: number | null
  readonly gist: string | null
  readonly distilled_at: string | null
  readonly compressed_at: string | null
  /** The work this episode records; unique when set. */
  readonly work_key: string | null
  /** The raw detail read back from the cold archive, when the row was compressed. */
  readonly archived_detail?: string | null
}

export interface NoteRow {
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
  /** The room's local beat this note was written at; null before v14. */
  readonly local_beat: number | null
  /** The local beat it was last touched at; null before v14. */
  readonly last_access_beat: number | null
}

/**
 * The columns recall reads from an episode: everything it ranks on, never
 * `detail` (the long field it never shows).
 */
export interface EpisodeHitRow {
  readonly id: number
  readonly summary: string
  readonly gist: string | null
  readonly importance: number
  readonly access_count: number
  readonly last_access: string
  readonly local_beat: number | null
  readonly last_access_beat: number | null
}

/** The columns recall reads from a note; its versioning metadata stays in SQL. */
export interface NoteHitRow {
  readonly id: number
  readonly text: string
  readonly strength: number
  readonly access_count: number
  readonly last_access: string
  readonly local_beat: number | null
  readonly last_access_beat: number | null
}

/** A row that can be vector-searched: its identity and its stored embedding. */
export interface EmbeddableRow {
  readonly id: number
  readonly embedding: Uint8Array | null
}

export interface ThreadRow {
  readonly id: number
  readonly title: string
  readonly status: ThreadStatus
  readonly summary: string
  readonly created: string
  readonly last_touched: string
}

export interface DayRow {
  readonly day: string
  readonly page: string | null
  readonly episode_count: number
  readonly consolidated_at: string | null
}

export interface LifeRow {
  readonly born_at: string
  readonly world_beats: number
  readonly lived_ticks: number
  readonly boots: number
  readonly last_seen_at: string
}

export interface InboxRow {
  readonly id: number
  readonly item: string
  readonly source: string
  readonly received_at: string
  readonly consumed_at: string | null
}

export interface DriveRow {
  readonly name: string
  readonly level: number
  readonly updated_at: string
}

export interface PartRow {
  readonly part_id: string
  readonly active: number
  readonly activated_at: string | null
}

export const toEpisode = (row: EpisodeRow): Episode => ({
  id: `episode:${row.id}`,
  type: "episode",
  ts: row.ts,
  day: row.day,
  kind: row.kind,
  summary: row.summary,
  // A compressed episode keeps its raw detail in the cold archive; the hot
  // column is empty and the archived copy is what a reader gets.
  detail: row.detail.length > 0 ? row.detail : (row.archived_detail ?? ""),
  importance: row.importance,
  valence: row.valence,
  strength: row.strength,
  accessCount: row.access_count,
  lastAccess: row.last_access,
  lastAccessBeat: row.last_access_beat,
  gist: row.gist,
  distilledAt: row.distilled_at,
  compressedAt: row.compressed_at,
})

/**
 * The source ids stored on a note. Only this store writes the column, so
 * anything but an array of strings is damage: it is reported and reads as
 * no sources.
 */
const sourceIdsOf = (row: NoteRow, onCorrupt?: (id: MemoryId, raw: string) => void): MemoryId[] => {
  const parsed = parseJson(row.source_ids)
  if (Array.isArray(parsed) && parsed.every((id): id is string => typeof id === "string")) return parsed
  onCorrupt?.(`note:${row.id}`, row.source_ids)
  return []
}

export const toNote = (row: NoteRow, onCorrupt?: (id: MemoryId, raw: string) => void): Note => ({
  id: `note:${row.id}`,
  type: "note",
  kind: row.kind,
  subject: row.subject,
  text: row.text,
  strength: row.strength,
  accessCount: row.access_count,
  lastAccess: row.last_access,
  lastAccessBeat: row.last_access_beat,
  validFrom: row.valid_from,
  validTo: row.valid_to,
  archivedAt: row.archived_at,
  sourceIds: sourceIdsOf(row, onCorrupt),
})

export const toThread = (row: ThreadRow): Thread => ({
  id: `thread:${row.id}`,
  type: "thread",
  title: row.title,
  status: row.status,
  summary: row.summary,
  createdAt: row.created,
  lastTouched: row.last_touched,
})

export const toDayPage = (row: DayRow): DayPage => ({
  day: row.day,
  page: row.page,
  episodeCount: row.episode_count,
  consolidatedAt: row.consolidated_at,
})

export const toLife = (row: LifeRow): LifeRecord => ({
  bornAt: row.born_at,
  worldBeats: row.world_beats,
  livedTicks: row.lived_ticks,
  boots: row.boots,
  lastSeenAt: row.last_seen_at,
})

export const toInboxItem = (row: InboxRow): InboxItem => ({
  id: row.id,
  item: row.item,
  source: row.source,
  receivedAt: row.received_at,
})

export const toPartState = (row: PartRow): PartState => ({
  partId: row.part_id,
  active: row.active === 1,
  activatedAt: row.activated_at,
})

/**
 * The meaningful, distinct terms of a query: stopwords and very short words
 * say nothing about what a text is about, and repeats add nothing either.
 */
const ftsTerms = (query: string): readonly string[] => [...new Set(termsOf(query))]

const matchAll = (terms: readonly string[]): string => terms.map((term) => `"${term}"`).join(" AND ")

const matchAny = (terms: readonly string[]): string => terms.map((term) => `"${term}"`).join(" OR ")

/**
 * Turn free text into a safe FTS5 MATCH expression that requires every
 * meaningful term. Precision first: the caller can fall back to
 * `toFtsFallbackQuery` when this finds nothing.
 */
export const toFtsQuery = (query: string): string | null => {
  const terms = ftsTerms(query)
  return terms.length === 0 ? null : matchAll(terms)
}

/** The same query widened: any meaningful term may match. */
export const toFtsFallbackQuery = (query: string): string | null => {
  const terms = ftsTerms(query)
  return terms.length === 0 ? null : matchAny(terms)
}

export interface ParsedMemoryId {
  readonly type: "episode" | "note" | "thread"
  readonly rowId: number
}

/** Split a public memory id like `episode:12` back into table and row. */
export const parseMemoryId = (id: MemoryId): ParsedMemoryId | null => {
  const match = /^(episode|note|thread):(\d+)$/.exec(id)
  if (match === null) return null
  return { type: match[1] as ParsedMemoryId["type"], rowId: Number(match[2]) }
}
