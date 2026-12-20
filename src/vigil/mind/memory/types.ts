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
  /** The local beat it was last touched at; `null` for rows from before beats. */
  readonly lastAccessBeat: number | null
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
  /** Wall-clock moment this belief was last read or touched. */
  readonly lastAccess: string
  /** The local beat it was last touched at; `null` for rows from before beats. */
  readonly lastAccessBeat: number | null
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

/** Two notes a linking pass might connect: no link exists between them yet. */
export interface NotePair {
  readonly from: MemoryId
  readonly to: MemoryId
}

/** An unresolved contradiction between two notes that are both still current. */
export interface Contradiction {
  readonly from: Note
  readonly to: Note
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
  /**
   * The last episode the page was written from. When the day has grown past
   * it, the write is refused: a final page never closes over an episode it
   * did not see.
   */
  readonly through?: MemoryId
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
  /**
   * The day's page: a running digest of new episodes while the day is lived,
   * replaced by the final summary once the day has been written up.
   */
  readonly page: string | null
  readonly episodeCount: number
  /** When the final page was written; `null` while the day is still open. */
  readonly consolidatedAt: string | null
}

/** What one housekeeping sweep of the memory file reclaimed. */
export interface MaintenanceReport {
  /** Consumed inbox rows deleted; pending rows are never touched. */
  readonly inboxPruned: number
  /** Chat transcript messages deleted. */
  readonly chatPruned: number
  /** Embeddings dropped from memories recall can no longer reach. */
  readonly embeddingsDropped: number
  /** Compressed episode details moved out of the hot tables into the archive. */
  readonly detailsArchived: number
  /** Bytes the live tables and their indexes occupy. */
  readonly hotBytes: number
  /** Bytes the cold archive occupies. */
  readonly archiveBytes: number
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
  /** Superseded versions and set-aside notes, newest first - what was believed before. */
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

/** Pluggable text embedder for vector recall. */
export interface Embedder {
  readonly id: string
  readonly dimensions: number
  readonly embed: (text: string) => readonly number[]
}

export interface MemoryOptions {
  /** SQLite filename; defaults to an in-memory database. */
  readonly filename?: string
  /** Injected clock so tests are deterministic. */
  readonly now?: () => Date
  /**
   * The room's current local beat, or a function reading it as it advances.
   * Memory ages in these beats - one local day is `BEATS_PER_DAY` of them -
   * and the wall clock is only an audit trail. Without it memories age by the
   * wall clock, which is what a bare database can offer.
   */
  readonly localBeat?: number | (() => number)
  /** Text embedder used for vector recall; without one recall is keyword-only. */
  readonly embed?: (text: string) => readonly number[]
  /** Named embedder descriptor; when provided, takes precedence over `embed`. */
  readonly embedder?: Embedder
  /**
   * A stored row that cannot be read is reported here and read as empty:
   * damage is logged, never thrown at the caller.
   */
  readonly onCorrupt?: (id: MemoryId, raw: string) => void
}

/** A current note's stored vector, read where it lives: what semantic work compares. */
export interface NoteVector {
  readonly id: MemoryId
  readonly embedding: Float32Array
}

export interface Memory {
  readonly writeEpisode: (input: EpisodeInput) => Episode
  readonly writeNote: (input: NoteInput) => Note
  readonly openThread: (input: ThreadInput) => Thread
  readonly updateThread: (id: MemoryId, patch: ThreadPatch) => Thread | null
  readonly rememberAbout: (entity: string) => EntityMemory
  /**
   * The k memories most worth waking to, for one query or many cues at once.
   * Many cues are searched separately and shared fairly, so no one cue fills
   * every slot; a memory found by two cues is returned once.
   */
  readonly recall: (query: string | readonly string[], k: number) => readonly RecallHit[]
  readonly openLoops: () => readonly Thread[]
  readonly dayPage: (day: string) => DayPage | null
  /** Write a day's final page. A day already written up is final and never rewritten. */
  readonly writeDayPage: (input: DayPageInput) => DayPage
  readonly link: (from: MemoryId, to: MemoryId, rel: string) => Link
  readonly touch: (id: MemoryId) => TouchedMemory | null
  /** Days with episodes whose page has not been written up yet. */
  readonly unconsolidatedDays: () => readonly string[]
  /** Every episode of one day, oldest first. */
  readonly episodesOfDay: (day: string) => readonly Episode[]
  /** Every written-up day page, oldest day first. */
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
  /** The stored vectors of those notes that have one, oldest first. */
  readonly currentNoteVectors: () => readonly NoteVector[]
  /** The newest current notes first, bounded - what a linking pass considers. */
  readonly recentNotes: (limit: number) => readonly Note[]
  /**
   * Pairs of the newest current notes with no link between them yet - either
   * direction, any relation - newest pair first.
   */
  readonly unlinkedNotePairs: (noteLimit: number) => readonly NotePair[]
  /** Active contradictions where both linked notes are still current and unarchived. */
  readonly contradictions: (limit?: number) => readonly Contradiction[]
  /** Most recent episodes, newest first. */
  readonly recentEpisodes: (limit?: number) => readonly Episode[]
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
  /**
   * Persist how I feel now; replaces the previous state. `feltAt` is when
   * those levels were true (the tick's wake) - without it the write's own
   * time is used, so a restart resumes where feeling stopped either way.
   */
  readonly writeDrives: (levels: Readonly<Record<string, number>>, feltAt?: string) => DriveState
  /** A small harness fact kept between lives (the breath), or null if never written. */
  readonly readState: (key: string) => string | null
  /** Keep a harness fact; writing the same key again replaces it. */
  readonly writeState: (key: string, value: string) => void
  /** Every harness fact whose key starts with `prefix`, in key order. */
  readonly readStates: (prefix: string) => readonly { readonly key: string; readonly value: string }[]
  /** Forget one harness fact; a key that was never written is a no-op. */
  readonly deleteState: (key: string) => void
  /** A durable counter (the room's quotas), or null if never written. */
  readonly readCounter: (key: string) => string | null
  /** Keep a durable counter; writing the same key again replaces it. */
  readonly writeCounter: (key: string, value: string) => void
  /** Every part of my body that was ever recorded, by id. */
  readonly parts: () => readonly PartState[]
  /** Record whether a part is attached; returns the part as stored. */
  readonly setPart: (partId: string, active: boolean, activatedAt: string | null) => PartState
  /** Read one computer note by title, or undefined when absent. */
  readonly readComputerNote: (title: string) => string | undefined
  /** Write or replace one computer note by title. */
  readonly writeComputerNote: (title: string, text: string) => void
  /** All computer note titles in insertion/update order. */
  readonly computerNoteTitles: () => readonly string[]
  /** Total character length across all computer notes. */
  readonly computerNotesLength: () => number
  /**
   * Run a synchronous group of memory work as one durable step: either every
   * write inside it happens or none does. Nested calls join the outer step, so
   * a commit can call `advanceLife` and still land atomically.
   */
  readonly transaction: <A>(body: () => A) => A
  /** Append one chat transcript message. */
  readonly appendChatMessage: (entry: { readonly from: string; readonly text: string; readonly ts: string }) => void
  /** Read the latest chat messages, oldest first. */
  readonly recentChatMessages: (limit: number) => readonly { readonly from: string; readonly text: string; readonly ts: string }[]
  /**
   * Housekeeping: forget inbox rows consumed and chat lines read before
   * `before`, drop embeddings nothing can reach any more, move compressed
   * detail into the cold archive, then checkpoint the write-ahead log and hand
   * free pages back to the filesystem. Returns what it reclaimed.
   */
  readonly maintain: (before: string) => MaintenanceReport
  /**
   * Fold the write-ahead log back into the database file when nothing blocks
   * it. Called after consolidation's write burst; safe at any time.
   */
  readonly checkpoint: () => void
  /** Close the database and release the room it was mounted as. */
  readonly close: () => void
}
