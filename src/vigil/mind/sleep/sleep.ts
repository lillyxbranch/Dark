import { Effect } from "effect"
import type { LinkJudgment, NotePairToJudge } from "../subconscious"
import type { Link, Memory, Note } from "../memory/store/memory"
import { termsOf } from "../../../shared/text"
import type { SleepModel } from "./model"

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
  const notes = new Map(memory.recentNotes(LINK_SCAN_LIMIT).map((note) => [note.id, note]))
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

/**
 * The nightly consolidation: write up every day that has ended since its page
 * was written, distill undistilled episodes into notes, then link what belongs
 * together.
 *
 * A day is written up once and is final afterwards. The day being lived keeps
 * its running digest instead - it is never summarized mid-day, so a hundred
 * episodes cost one page call, at the end, not one per batch. The final write
 * carries the last episode it saw, so a page can never close over an episode
 * written while the model was thinking.
 *
 * Everything is derived from what memory already holds, so a restart changes
 * nothing: a written-up day is skipped, a distilled episode is skipped, and a
 * link that exists is not duplicated.
 */
export const nightly = (ports: SleepPorts): Effect.Effect<NightlyReport, unknown> =>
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

    const notes: string[] = []
    const undistilled = ports.memory.undistilledEpisodes(EXTRACTION_LIMIT)
    if (undistilled.length > 0) {
      const sourceIds = undistilled.map((episode) => episode.id)
      const activeTensions = ports.memory.contradictions(5)
      const extracted = yield* ports.model.extract(undistilled, activeTensions)
      // One durable step: the notes and the marks that say they are safe land
      // together, so a crash can never sleep over an episode without its note.
      const written = ports.memory.transaction(() => {
        const ids = extracted.map(
          (entry) =>
            ports.memory.writeNote({
              kind: entry.kind,
              subject: entry.subject,
              text: entry.text,
              sourceIds,
            }).id,
        )
        ports.memory.markDistilled(sourceIds)
        return ids
      })
      notes.push(...written)
    }

    const linkReport = yield* autoLinkWithSnap(ports.memory, ports.judgeLinks)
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

/**
 * Merge notes that say the same thing: the strongest copy stays current, the
 * others are archived and linked to it. Nothing is deleted.
 */
export const mergeDuplicates = (memory: Memory): readonly string[] => {
  const kept = new Map<string, Note>()
  const merged: string[] = []
  for (const note of memory.currentNotes()) {
    const key = note.text.trim().toLowerCase()
    const incumbent = kept.get(key)
    if (incumbent === undefined) {
      kept.set(key, note)
      continue
    }
    const [keep, drop] = note.strength > incumbent.strength ? [note, incumbent] : [incumbent, note]
    kept.set(key, keep)
    memory.link(drop.id, keep.id, "duplicate")
    if (memory.archiveNote(drop.id) !== null) merged.push(drop.id)
  }
  return merged
}

/**
 * The weekly reflection across the day pages.
 *
 * A week is reflected once: the subject names the last day it saw, and an
 * existing reflection under that subject means the week was already thought
 * through - even after a restart, because the check lives in memory itself.
 */
export const weekly = (ports: SleepPorts): Effect.Effect<WeeklyReport, unknown> =>
  Effect.gen(function* () {
    const merged = mergeDuplicates(ports.memory)
    const pages = ports.memory.dayPages()
    const latest = pages[pages.length - 1]
    if (latest === undefined) return { reflection: null, merged }
    const subject = reflectionSubject(latest.day)
    if (ports.memory.rememberAbout(subject).current.length > 0) return { reflection: null, merged }

    const text = yield* ports.model.reflect(pages)
    if (text === null || text.trim().length === 0) return { reflection: null, merged }
    const cleaned = text.trim()
    const note = ports.memory.writeNote({ kind: "reflection", subject, text: cleaned })
    ports.memory.enqueueInbox({
      source: "reflection",
      item: `A thought from looking back over my week: ${cleaned}`,
    })
    return { reflection: note.id, merged }
  })
