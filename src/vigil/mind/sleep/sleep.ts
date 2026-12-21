import { Effect } from "effect"
import type { LinkJudgment, NotePairToJudge } from "../subconscious"
import type { Episode, Link, MaintenanceReport, Memory, MemoryId, Note } from "../memory/store/memory"
import { cosineSimilarity } from "../memory/retrieval/embedding"
import { termsOf } from "../../../shared/text"
import { DAY_MS } from "../../../shared/time"
import { LINGER_NOTE_SUBJECT } from "../tick/tools"
import type { ExtractedNote, SleepModel } from "./model"

/** What one sleep job runs against: the mind, the model work of sleep, and optional Snap link judgment. */
export interface SleepPorts {
  readonly memory: Memory
  readonly model: SleepModel
  readonly judgeLinks?: (pairs: readonly NotePairToJudge[]) => Effect.Effect<readonly LinkJudgment[]>
  /**
   * The local day being lived, `YYYY-MM-DD`, read when the job runs. Its page
   * stays a running digest: only days that have ended are written up.
   */
  readonly today?: () => string
}

/** How many episodes one night distills: sleep is bounded, the backlog waits. */
export const EXTRACTION_LIMIT = 50

/** How many current notes one linking pass scans. */
export const LINK_SCAN_LIMIT = 200

/** The relation auto-linking writes between notes that belong together. */
export const RELATED_LINK = "related"
/** The relation auto-linking writes between notes that disagree. */
export const CONTRADICTS_LINK = "contradicts"

/** Two notes are related when they share at least this many meaningful terms (heuristic fallback). */
export const MIN_SHARED_TERMS = 2
/** Maximum candidate pairs sent to Snap in a single nightly call. */
export const MAX_LINK_PAIRS = 256

/** The meaningful words two texts share, sorted - how related they read. */
export const sharedTerms = (a: string, b: string): readonly string[] => {
  const right = new Set(termsOf(b))
  return [...new Set(termsOf(a))].filter((term) => right.has(term)).sort()
}

/**
 * The newest unlinked note pairs that share at least `minTerms` meaningful
 * terms, capped at `MAX_LINK_PAIRS`. Already-linked pairs never appear, so
 * every pass spends its budget on pairs that can still become links.
 */
const candidatePairs = (memory: Memory, minTerms: number): readonly (readonly [Note, Note])[] => {
  // The lingering thought is not a belief: even a legacy linger note that
  // somehow escaped archiving is never linked to anything.
  const notes = new Map(
    memory
      .recentNotes(LINK_SCAN_LIMIT)
      .filter((note) => note.subject !== LINGER_NOTE_SUBJECT)
      .map((note) => [note.id, note]),
  )
  const pairs: (readonly [Note, Note])[] = []
  for (const pair of memory.unlinkedNotePairs(LINK_SCAN_LIMIT)) {
    if (pairs.length >= MAX_LINK_PAIRS) break
    const from = notes.get(pair.from)
    const to = notes.get(pair.to)
    if (from === undefined || to === undefined) continue
    if (sharedTerms(`${from.subject} ${from.text}`, `${to.subject} ${to.text}`).length < minTerms) continue
    pairs.push([from, to])
  }
  return pairs
}

/**
 * Link notes that read as being about the same thing.
 *
 * Pairs are the newest unlinked ones first and the pass stops at
 * `MAX_LINK_PAIRS`, so a long-lived mind still makes progress each night
 * without re-walking pairs it already linked.
 */
export const autoLink = (memory: Memory): readonly Link[] =>
  candidatePairs(memory, MIN_SHARED_TERMS).map(([from, to]) => memory.link(from.id, to.id, RELATED_LINK))

/** Summary of how auto-linking connected notes during a night. */
export interface AutoLinkReport {
  readonly links: readonly Link[]
  readonly related: number
  readonly contradicts: number
  readonly source: "snap" | "heuristic"
}

/**
 * Link notes using Snap when available (prefiltered by >= 1 shared meaningful
 * term, capped at 256 pairs), classifying each pair as `related`, `contradicts`,
 * or `unrelated`. Falls back to the deterministic `sharedTerms >= 2` heuristic
 * when Snap is absent or returns no confident verdicts.
 */
export const autoLinkWithSnap = (
  memory: Memory,
  judgeLinks?: (pairs: readonly NotePairToJudge[]) => Effect.Effect<readonly LinkJudgment[]>,
): Effect.Effect<AutoLinkReport> =>
  Effect.gen(function* () {
    if (judgeLinks === undefined) {
      const links = autoLink(memory)
      return { links, related: links.length, contradicts: 0, source: "heuristic" }
    }

    const candidates: NotePairToJudge[] = candidatePairs(memory, 1).map(([from, to]) => ({
      key: `pair:${from.id}:${to.id}`,
      from: { id: from.id, subject: from.subject, text: from.text },
      to: { id: to.id, subject: to.subject, text: to.text },
    }))

    if (candidates.length === 0) {
      return { links: [], related: 0, contradicts: 0, source: "snap" }
    }

    const verdicts = yield* judgeLinks(candidates).pipe(Effect.catchCause(() => Effect.succeed([])))
    if (verdicts.length === 0) {
      const links = autoLink(memory)
      return { links, related: links.length, contradicts: 0, source: "heuristic" }
    }

    const byKey = new Map(candidates.map((pair) => [pair.key, pair]))
    const links: Link[] = []
    let related = 0
    let contradicts = 0
    for (const verdict of verdicts) {
      const pair = byKey.get(verdict.key)
      if (pair === undefined || verdict.relation === "unrelated") continue
      if (verdict.relation === "related") related += 1
      else contradicts += 1
      links.push(memory.link(pair.from.id, pair.to.id, verdict.relation))
    }
    return { links, related, contradicts, source: "snap" }
  })

/** What the night did: days written up, notes distilled, links made. */
export interface NightlyReport {
  readonly days: readonly string[]
  readonly notes: readonly string[]
  readonly links: number
  readonly linkSummary?: {
    readonly related: number
    readonly contradicts: number
    readonly source: "snap" | "heuristic"
  }
}

/** How long consumed inbox rows and chat lines are kept before the sweep. */
export const RETENTION_DAYS = 30

/**
 * The housekeeping pass that follows consolidation: forget what is older than
 * the retention window, shed embeddings recall can no longer reach, finish the
 * archive move, and checkpoint and vacuum the file so it stays bounded.
 */
export const sweep = (memory: Memory, at: Date): MaintenanceReport =>
  memory.maintain(new Date(at.getTime() - RETENTION_DAYS * DAY_MS).toISOString())

/**
 * The episodes one extracted note names as its sources, or the whole batch
 * when it names none that exist: a note always knows at least where it came
 * from.
 */
const noteSourceIds = (
  entry: ExtractedNote,
  batch: readonly Episode[],
  wholeBatch: readonly MemoryId[],
): readonly MemoryId[] => {
  const named = new Set<MemoryId>()
  for (const index of entry.sourceEpisodeIndices ?? []) {
    const episode = batch[index]
    if (episode !== undefined) named.add(episode.id)
  }
  return named.size === 0 ? wholeBatch : [...named]
}

/**
 * Write up every day that has ended since its page was written: one page per
 * day, once, and only from the episodes it read.
 *
 * A day is written up once and is final afterwards. The day being lived keeps
 * its running digest instead - it is never summarized mid-day, so a hundred
 * episodes cost one page call, at the end, not one per batch. The final write
 * carries the last episode it saw, so a page can never close over an episode
 * written while the model was thinking.
 */
export const closeDayPages = (ports: SleepPorts): Effect.Effect<readonly string[], unknown> =>
  Effect.gen(function* () {
    const days: string[] = []
    const today = ports.today?.()
    for (const day of ports.memory.unconsolidatedDays()) {
      if (today !== undefined && day >= today) continue
      const episodes = ports.memory.episodesOfDay(day)
      if (episodes.length === 0) continue
      const page = (yield* ports.model.dayPage({ day, episodes })).trim()
      if (page.length === 0) continue
      const last = episodes[episodes.length - 1]
      const written = ports.memory.writeDayPage({
        day,
        page,
        ...(last === undefined ? {} : { through: last.id }),
      })
      if (written.consolidatedAt !== null) days.push(day)
    }
    return days
  })

/**
 * Distill undistilled episodes into notes, a bounded batch at a time. One
 * durable step: the notes and the marks that say they are safe land together,
 * so a crash can never sleep over an episode without its note.
 */
export const distillEpisodes = (ports: SleepPorts): Effect.Effect<readonly string[], unknown> =>
  Effect.gen(function* () {
    const undistilled = ports.memory.undistilledEpisodes(EXTRACTION_LIMIT)
    if (undistilled.length === 0) return []
    const sourceIds = undistilled.map((episode) => episode.id)
    const activeTensions = ports.memory.contradictions(5)
    const extracted = yield* ports.model.extract(undistilled, activeTensions)
    return ports.memory.transaction(() => {
      const ids = extracted.map(
        (entry) =>
          ports.memory.writeNote({
            kind: entry.kind,
            subject: entry.subject,
            text: entry.text,
            sourceIds: noteSourceIds(entry, undistilled, sourceIds),
          }).id,
      )
      ports.memory.markDistilled(sourceIds)
      return ids
    })
  })

/** Link notes that belong together, by Snap when it can judge, else by shared words. */
export const linkNotes = (ports: SleepPorts): Effect.Effect<AutoLinkReport> =>
  autoLinkWithSnap(ports.memory, ports.judgeLinks)

/**
 * The nightly consolidation: write up every day that has ended, distill
 * undistilled episodes into notes, then link what belongs together.
 *
 * Everything is derived from what memory already holds, so a restart changes
 * nothing: a written-up day is skipped, a distilled episode is skipped, and a
 * link that exists is not duplicated.
 */
export const nightly = (ports: SleepPorts): Effect.Effect<NightlyReport, unknown> =>
  Effect.gen(function* () {
    const days = yield* closeDayPages(ports)
    const notes = yield* distillEpisodes(ports)
    const linkReport = yield* linkNotes(ports)
    // The night's writes are done: fold the WAL back into the database file so
    // a long life does not leave a growing journal behind.
    ports.memory.checkpoint()
    return {
      days,
      notes,
      links: linkReport.links.length,
      linkSummary: {
        related: linkReport.related,
        contradicts: linkReport.contradicts,
        source: linkReport.source,
      },
    }
  })

/** Retention below which a memory is worn enough to be compressed or archived. */
export const DECAY_BELOW = 0.1

/** How many fading memories one decay pass examines. */
export const DECAY_LIMIT = 100

/** What decay wore away: episodes compressed to gist, notes archived. */
export interface DecayReport {
  readonly compressed: readonly string[]
  readonly archived: readonly string[]
}

/**
 * Retention decay: `R = exp(-Δt / S)` decides what is wearing away.
 *
 * Episodes below the floor are compressed to a gist - kept, never deleted -
 * and notes below it are archived. Both marks make a second pass a no-op, so
 * decay can run as often as the cron likes.
 */
export const decay = (ports: SleepPorts): Effect.Effect<DecayReport, unknown> =>
  Effect.gen(function* () {
    const compressed: string[] = []
    const archived: string[] = []
    for (const memory of ports.memory.fadingMemories(DECAY_LIMIT)) {
      if (memory.retention >= DECAY_BELOW) continue
      if (memory.type === "episode") {
        if (memory.compressed) continue
        const gist = (yield* ports.model.gist(memory)).trim()
        if (gist.length === 0) continue
        if (ports.memory.compressEpisode(memory.id, gist) !== null) compressed.push(memory.id)
      } else {
        if (memory.archived) continue
        if (ports.memory.archiveNote(memory.id) !== null) archived.push(memory.id)
      }
    }
    return { compressed, archived }
  })

/** Fading memories this important still resurface. */
export const REHEARSAL_IMPORTANCE = 0.6

/** Retention below which an important memory is worth rehearsing. */
export const REHEARSAL_BELOW = 0.3

/** How many fading memories one rehearsal pass scans. */
export const REHEARSAL_SCAN = 100

/** How many memories one rehearsal revives: sleep is quiet. */
export const REHEARSAL_LIMIT = 3

/** What rehearsal brought back to the surface. */
export interface RehearsalReport {
  readonly rehearsed: readonly string[]
}

/**
 * Rehearsal: resurface what mattered and is fading.
 *
 * Touching a memory is how it is rehearsed - strength rises with diminishing
 * returns and retention resets - so what was rehearsed does not fade again
 * until it has earned it. A note rehearsed out of the archive comes back into
 * play: archived things may resurface, they are never gone. A second pass
 * therefore finds nothing to revive.
 */
export const rehearse = (ports: SleepPorts): Effect.Effect<RehearsalReport> => {
  const chosen = ports.memory
    .fadingMemories(REHEARSAL_SCAN)
    .filter((memory) => memory.importance >= REHEARSAL_IMPORTANCE && memory.retention < REHEARSAL_BELOW)
    .sort((a, b) => b.importance - a.importance || a.retention - b.retention || a.id.localeCompare(b.id))
    .slice(0, REHEARSAL_LIMIT)
  for (const memory of chosen) {
    ports.memory.touch(memory.id)
    ports.memory.enqueueInbox({
      source: "memory",
      item: `Something half-forgotten came back to me: ${memory.text}`,
    })
  }
  return Effect.succeed({ rehearsed: chosen.map((memory) => memory.id) })
}

/** The subject a week's reflection is versioned under. */
export const reflectionSubject = (through: string): string => `weekly reflection through ${through}`

/** What the week did: the reflection written, and duplicates merged away. */
export interface WeeklyReport {
  readonly reflection: string | null
  readonly merged: readonly string[]
}

/** How close two notes' meanings must be before one can merge into the other. */
export const DUPLICATE_SIMILARITY = 0.85

/** How sure Snap must be that a paraphrase pair is related before it merges. */
export const DUPLICATE_CONFIRM_CONFIDENCE = 0.5

/** The form two notes are identical in: exact text, case and padding aside. */
const textKey = (note: Note): string => note.text.trim().toLowerCase()

interface MergeCluster {
  /** The strongest copy: what every merged member is linked to. */
  readonly keep: Note
  readonly vector: Float32Array | undefined
  readonly members: Note[]
}

/**
 * Merge notes that say the same thing: the strongest copy stays current, the
 * others are linked to it as `duplicate` and archived. Nothing is ever deleted.
 *
 * Identical text merges outright. Paraphrases need their stored vectors to be
 * at least `DUPLICATE_SIMILARITY` close; when Snap is present it must confirm
 * each paraphrase as related before it merges, and a `contradicts` or
 * `unrelated` verdict - or no verdict at all - vetoes it. A judge that fails
 * simply leaves the paraphrase merges for another week.
 */
export const mergeDuplicates = (
  memory: Memory,
  judgeLinks?: (pairs: readonly NotePairToJudge[]) => Effect.Effect<readonly LinkJudgment[]>,
): Effect.Effect<readonly string[]> =>
  Effect.gen(function* () {
    const notes = memory.currentNotes()
    if (notes.length < 2) return []
    const vectors = new Map(memory.currentNoteVectors().map((vector) => [vector.id, vector.embedding]))

    // Strongest first, so a cluster's keeper is the copy held hardest.
    const ordered = [...notes].sort((a, b) => b.strength - a.strength || a.id.localeCompare(b.id))

    // Identical text groups first: certainty, and no vector needed.
    const byText = new Map<string, MergeCluster>()
    for (const note of ordered) {
      const key = textKey(note)
      const group = byText.get(key)
      if (group === undefined) byText.set(key, { keep: note, vector: vectors.get(note.id), members: [] })
      else group.members.push(note)
    }

    // Then the groups themselves can be paraphrases of one another.
    const clusters: MergeCluster[] = []
    for (const group of byText.values()) {
      const vector = group.vector
      const near =
        vector === undefined
          ? undefined
          : clusters.find(
              (cluster) =>
                cluster.vector !== undefined &&
                cluster.vector.length === vector.length &&
                cosineSimilarity(vector, cluster.vector) >= DUPLICATE_SIMILARITY,
            )
      if (near === undefined) {
        clusters.push(group)
        continue
      }
      near.members.push(group.keep, ...group.members)
    }

    // Paraphrases are the only merges a judge has anything to say about.
    const proposed = clusters.flatMap((cluster) =>
      cluster.members
        .filter((member) => textKey(member) !== textKey(cluster.keep))
        .map((member) => ({ drop: member, keep: cluster.keep })),
    )
    const confirmed = new Set<string>()
    if (judgeLinks === undefined) {
      // No judge to ask: the vectors decide.
      for (const { drop, keep } of proposed) confirmed.add(`duplicate:${drop.id}:${keep.id}`)
    } else if (proposed.length > 0) {
      const pairs: NotePairToJudge[] = proposed.map(({ drop, keep }) => ({
        key: `duplicate:${drop.id}:${keep.id}`,
        from: { id: drop.id, subject: drop.subject, text: drop.text },
        to: { id: keep.id, subject: keep.subject, text: keep.text },
      }))
      const verdicts = yield* judgeLinks(pairs).pipe(Effect.catchCause(() => Effect.succeed([])))
      for (const verdict of verdicts) {
        if (verdict.relation === "related" && verdict.confidence >= DUPLICATE_CONFIRM_CONFIDENCE) {
          confirmed.add(verdict.key)
        }
      }
    }

    const merged: string[] = []
    for (const cluster of clusters) {
      for (const member of cluster.members) {
        const paraphrase = textKey(member) !== textKey(cluster.keep)
        if (paraphrase && !confirmed.has(`duplicate:${member.id}:${cluster.keep.id}`)) continue
        memory.link(member.id, cluster.keep.id, "duplicate")
        if (memory.archiveNote(member.id) !== null) merged.push(member.id)
      }
    }
    return merged
  })

/**
 * The weekly reflection across the day pages.
 *
 * A week is reflected once: the subject names the last day it saw, and an
 * existing reflection under that subject means the week was already thought
 * through - even after a restart, because the check lives in memory itself.
 */
export const reflect = (ports: SleepPorts): Effect.Effect<string | null, unknown> =>
  Effect.gen(function* () {
    const pages = ports.memory.dayPages()
    const latest = pages[pages.length - 1]
    if (latest === undefined) return null
    const subject = reflectionSubject(latest.day)
    if (ports.memory.rememberAbout(subject).current.length > 0) return null

    const text = yield* ports.model.reflect(pages)
    if (text === null || text.trim().length === 0) return null
    const cleaned = text.trim()
    const note = ports.memory.writeNote({ kind: "reflection", subject, text: cleaned })
    ports.memory.enqueueInbox({
      source: "reflection",
      item: `A thought from looking back over my week: ${cleaned}`,
    })
    return note.id
  })

/** A week's sleep: merge what says the same thing, then reflect across the pages. */
export const weekly = (ports: SleepPorts): Effect.Effect<WeeklyReport, unknown> =>
  Effect.gen(function* () {
    const merged = yield* mergeDuplicates(ports.memory, ports.judgeLinks)
    const reflection = yield* reflect(ports)
    return { reflection, merged }
  })
