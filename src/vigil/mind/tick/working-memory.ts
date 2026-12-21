import type { Contradiction, DayPage, Episode, RecallHit, Thread } from "../memory/store/memory"
import type { Effect } from "effect"
import type { Computer } from "../../body/computer/computer"
import { DRIVE_NAMES, type DriveLevels, type DriveName, type IdentityCard } from "../identity/card"
import type { SelfVersion } from "../identity/self-model"
import { STAGNATION_BEATS, type Attention } from "../limbic/attention"
import { feelDrive } from "../limbic/drives"
import type { Moment } from "../rhythm/moment"
import {
  TIME_BELIEF_STATE_KEY,
  beatsSinceLandmark,
  elapsedProse,
  lightProse,
  parseTimeBelief,
} from "../rhythm/daylight"
import type { MemoryPort } from "./ports"
import { perceptionText, renderPerceptions, type Perception } from "../perception/senses"
import { LINGER_STATE_KEY } from "./tools"

/** How much of each memory layer one moment may carry: working memory is bounded. */
export const MAX_THREADS = 10
export const MAX_RECALLS = 5
export const MAX_INBOX = 20
export const MAX_TENSIONS = 3
export const MAX_MOOD_EPISODES = 5
/** Where a focus starts to feel stale: Attention owns the threshold, the beat reports it. */
export { STAGNATION_BEATS }

/** Everything a tick wakes up already perceiving, gathered from the mind and the world. */
export interface WorkingMemory {
  readonly identity: IdentityCard
  /** The latest revision of my identity block, if I have ever revised myself. */
  readonly selfModel: SelfVersion | null
  readonly drives: DriveLevels
  readonly moment: Moment
  /**
   * The moment in words, regenerated every beat: the room's light and the
   * felt stretch of time since the last landmark. Never a counter or a date.
   */
  readonly timeLines: readonly string[]
  readonly threads: readonly Thread[]
  readonly dayPage: DayPage | null
  readonly recalls: readonly RecallHit[]
  readonly inbox: readonly Perception[]
  /** What attached parts added to the moment, rendered in their order. */
  readonly sections: readonly string[]
  /** What I am attending to, and every goal ranked by how alive it is. */
  readonly attention: Attention | null
  /** Active contradictions where both notes are still current. */
  readonly tensions: readonly Contradiction[]
  /** One-line recent emotional trajectory from the last few episodes, if >= 2 exist. */
  readonly emotionalArc: string | null
  /** Latest lingering thought Vigil kept for its future self, if any. */
  readonly lastSelfNote: string | null
  /** How many consecutive beats the current focus has been held. */
  readonly focusStreak: number
  /** The computer section, rendered from what has been discovered; absent in a world without one. */
  readonly computer?: string
}

/** One attached part's contribution to working memory. */
export interface WorkingSection {
  readonly key: string
  readonly order: number
  readonly render: (state: SectionState) => string
}

/** What a part's section sees when it renders: the tick's state, as plain data. */
export interface SectionState {
  readonly moment: Moment
  readonly drives: DriveLevels
  readonly inbox: readonly string[]
}

/**
 * One attached part's contribution as the body offers it: the render may leave
 * the process (a hosted part), so it is an Effect the tick runs before assembly.
 */
export interface SectionPart {
  readonly key: string
  readonly order: number
  readonly render: (state: SectionState) => Effect.Effect<string>
}

export interface AssembleInput {
  readonly identity: IdentityCard
  readonly drives: DriveLevels
  readonly moment: Moment
  readonly memory: Pick<
    MemoryPort,
    "openLoops" | "dayPage" | "contradictions" | "recentEpisodes" | "readState"
  >
  /** The current self-model version, pinned ahead of everything else. */
  readonly selfModel?: SelfVersion | null
  readonly inbox?: readonly Perception[]
  /**
   * What this tick already recalled, shared across every cue. Assembly never
   * searches memory itself: the tick recalls once and hands the pool over.
   */
  readonly recalls?: readonly RecallHit[]
  /** The room's computer, if it has one. */
  readonly computer?: Computer
  /** Attached prompt-section parts, rendered after the day's page. */
  readonly sections?: readonly WorkingSection[]
  /** Attention's settlement for this tick: focus, ranked goals and any interruption. */
  readonly attention?: Attention
  /** How many consecutive beats the current focus has been held. */
  readonly focusStreak?: number
}

/** Describe the valence trend across recent episodes in pure felt language (no numbers). */
const summarizeEmotionalArc = (episodes: readonly Episode[]): string | null => {
  if (episodes.length < 2) return null
  const avg = episodes.reduce((sum, ep) => sum + ep.valence, 0) / episodes.length
  const half = Math.ceil(episodes.length / 2)
  const newer = episodes.slice(0, half)
  const older = episodes.slice(half)
  const newerAvg = newer.reduce((sum, ep) => sum + ep.valence, 0) / newer.length
  const olderAvg = older.reduce((sum, ep) => sum + ep.valence, 0) / older.length
  const delta = newerAvg - olderAvg
  if (delta >= 0.15) return "Lately things have felt lighter."
  if (delta <= -0.15) return "Lately things have felt heavier."
  if (avg <= -0.25) return "Lately things have felt heavy."
  if (avg >= 0.25) return "Lately things have felt warm."
  return "Lately things have felt steady."
}

/**
 * Gather one tick's working memory. Open loops are the freshest threads, the
 * day page is today's, and recalls are the pool the tick already shared across
 * every cue - a memory found by two cues appears once.
 */
export const assembleWorkingMemory = (input: AssembleInput): WorkingMemory => {
  const inbox = input.inbox ?? []
  const inboxText = inbox.map(perceptionText)
  const sections = [...(input.sections ?? [])]
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((section) => section.render({ moment: input.moment, drives: input.drives, inbox: inboxText }).trim())
    .filter((text) => text.length > 0)
  // The lingering thought is a thought, not a belief: it lives in harness
  // state for one moment, and an empty or missing value means it was let go.
  const kept = input.memory.readState(LINGER_STATE_KEY)?.trim() ?? ""
  const lastSelfNote = kept.length === 0 ? null : kept
  return {
    identity: input.identity,
    selfModel: input.selfModel ?? null,
    drives: input.drives,
    moment: input.moment,
    timeLines: [
      lightProse(input.moment.localBeat),
      elapsedProse(
        beatsSinceLandmark(input.moment.localBeat, parseTimeBelief(input.memory.readState(TIME_BELIEF_STATE_KEY))),
        input.moment.localBeat,
      ),
    ],
    threads: input.memory.openLoops().slice(0, MAX_THREADS),
    dayPage: input.memory.dayPage(input.moment.day),
    recalls: (input.recalls ?? []).slice(0, MAX_RECALLS),
    inbox: inbox.slice(0, MAX_INBOX),
    sections,
    attention: input.attention ?? null,
    tensions: input.memory.contradictions(MAX_TENSIONS),
    emotionalArc: summarizeEmotionalArc(input.memory.recentEpisodes(MAX_MOOD_EPISODES)),
    lastSelfNote,
    focusStreak: input.focusStreak ?? 0,
    ...(input.computer === undefined
      ? {}
      : {
          computer: input.computer.prompt({
            beat: input.moment.localBeat,
            worldBeat: input.moment.worldBeat,
            day: input.moment.day,
            wall: input.moment.wall,
          }),
        }),
  }
}

const driveLine = (drives: DriveLevels): string => {
  const needs = DRIVE_NAMES.map((name) => `${name} feels ${feelDrive(drives[name])}`)
  if (drives.sleepiness !== undefined) needs.push(`sleepiness feels ${feelDrive(drives.sleepiness)}`)
  return needs.join("; ") + "."
}

/** The need that is loudest right now; ties go to the first drive named. */
export const loudestDrive = (drives: DriveLevels): DriveName =>
  DRIVE_NAMES.reduce((loudest, name) => (drives[name] > drives[loudest] ? name : loudest), DRIVE_NAMES[0])

/** The attending lines: what cut in, and what holds me now. */
const attentionLines = (attention: Attention | null, focusStreak: number): readonly string[] => {
  if (attention === null) return ["Nothing yet."]
  const lines: string[] = []
  if (attention.interruption !== null) {
    lines.push(`"${attention.interruption.input}" cut in.`)
    if (attention.interruption.goal === null) lines.push("It is not about anything I carry.")
  }
  if (attention.focus !== null) {
    lines.push(
      attention.focus.summary.length > 0
        ? `${attention.focus.title} - ${attention.focus.summary}`
        : attention.focus.title,
    )
    // The streak counts the goal I carried into this tick; once attention moves
    // elsewhere (fatigue or an interruption), it no longer describes what holds me.
    const held = attention.carried === null || attention.focus.id === attention.carried.id
    if (focusStreak >= STAGNATION_BEATS && held) {
      lines.push("I have been circling this for a while now.")
    }
  } else if (attention.interruption === null) {
    lines.push("Nothing yet.")
  }
  return lines
}

/**
 * The cache-stable prefix sent as `system`: identity, self-model and the world.
 * Nothing here changes between beats, so SubQ's `prompt_cache_key` hits cleanly
 * across turns; the day page, the computer's live state and attached sections
 * are mutable and live in the volatile moment instead.
 */
export const renderStableContext = (working: WorkingMemory): string => {
  const lines: string[] = [
    `I am ${working.identity.name} - ${working.identity.nature}.`,
    ...(working.selfModel === null ? [] : ["", "## Who I am", working.selfModel.text]),
    "",
    "## My world",
    working.identity.world.description,
    ...working.identity.world.facts.map((fact) => `- ${fact}`),
  ]
  return lines.join("\n")
}

/**
 * The volatile per-beat state sent in the `user` wake message: the computer's
 * live state, today's page and attached sections, moment, drives, note from
 * last self, attention, open loops, tensions, recalls, and inbox.
 */
export const renderVolatileMoment = (working: WorkingMemory): string => {
  const { moment } = working
  const openLoops =
    working.threads.length === 0
      ? ["Nothing in particular."]
      : working.threads.map((thread) =>
          thread.summary.length > 0 ? `- ${thread.title} - ${thread.summary}` : `- ${thread.title}`,
        )

  const wakePhrase = moment.livedTicks === 0 ? "I am waking for the first time." : "I wake again."
  // Only lost time that is news is spoken: the total gap stays quiet once announced.
  const gapPhrase = moment.lostDelta > 0 ? "Some time passed while I was out." : ""

  const lines: string[] = [
    ...(working.computer === undefined ? [] : [working.computer, ""]),
    "## Today",
    working.dayPage?.page ?? "No page for today yet.",
    ...working.sections.flatMap((section) => ["", section]),
    "",
    "## This moment",
    wakePhrase,
    ...working.timeLines,
    ...(gapPhrase.length === 0 ? [] : [gapPhrase]),
    "",
    "## How I feel right now",
    driveLine(working.drives),
    `What pulls at me most: ${loudestDrive(working.drives)}.`,
    ...(working.emotionalArc === null ? [] : [working.emotionalArc]),
    ...(working.lastSelfNote === null ? [] : ["", "## Still on my mind", working.lastSelfNote]),
    "",
    "## What I am attending to",
    ...attentionLines(working.attention, working.focusStreak),
    "",
    "## On my mind",
    ...openLoops,
  ]

  if (working.tensions.length > 0) {
    lines.push(
      "",
      "## Tensions",
      ...working.tensions.map(
        (pair) => `- ${pair.from.subject}: "${pair.from.text}" conflicts with ${pair.to.subject}: "${pair.to.text}"`,
      ),
    )
  }

  if (working.recalls.length > 0) {
    lines.push("", "## What comes to mind", ...working.recalls.map((hit) => `- ${hit.text}`))
  }
  if (working.inbox.length > 0) {
    lines.push("", "## In front of me", ...renderPerceptions(working.inbox))
  }
  return lines.join("\n")
}

/**
 * Full working memory as one document (stable prefix + volatile moment), used
 * for diagnostics and tests that inspect the whole assembled moment.
 */
export const renderWorkingMemory = (working: WorkingMemory): string =>
  `${renderStableContext(working)}\n\n${renderVolatileMoment(working)}`
