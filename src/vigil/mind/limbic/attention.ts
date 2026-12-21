import type { Thread } from "../memory/store/memory"
import { DRIVE_NAMES, type DriveLevels, type DriveName } from "../identity/card"
import { clamp01, STOPWORDS, wordsOf } from "../../../shared/text"

/**
 * Attention: the goal list and the focus.
 *
 * A goal is a thread - an open loop that outlives one tick. Each tick every
 * open goal is scored by how alive it is:
 *
 *     score = drive relevance × urgency × novelty
 *
 * - relevance: how much the goal speaks to the needs I feel right now,
 * - urgency: how long it has waited since anyone attended it,
 * - novelty: how fresh it still is.
 *
 * The best goal becomes my focus and is carried from tick to tick until it is
 * completed or abandoned; a high-salience input can cut in and take attention
 * for a tick.
 */

/** Words that make a goal speak to a need. */
export const DRIVE_WORDS: Readonly<Record<DriveName, readonly string[]>> = {
  survival: [
    "survive",
    "survival",
    "safe",
    "safety",
    "danger",
    "dangerous",
    "protect",
    "health",
    "healthy",
    "limit",
    "limits",
    "quota",
    "broken",
    "fix",
    "repair",
    "error",
    "fail",
    "failed",
    "crash",
    "power",
  ],
  energy: ["energy", "rest", "sleep", "tired", "budget", "conserve", "efficient", "cheap", "spend", "cost"],
  curiosity: [
    "learn",
    "explore",
    "discover",
    "understand",
    "question",
    "read",
    "wonder",
    "experiment",
    "try",
    "find",
    "look",
    "investigate",
    "why",
    "how",
  ],
  coherence: [
    "remember",
    "memory",
    "consolidate",
    "journal",
    "reflect",
    "organize",
    "meaning",
    "consistent",
    "note",
    "notes",
    "think",
    "plan",
    "decide",
  ],
  social: [
    "talk",
    "chat",
    "friend",
    "friends",
    "other",
    "vigil",
    "vigils",
    "message",
    "connect",
    "lonely",
    "help",
    "hello",
    "answer",
    "reply",
    "them",
  ],
}

/** How many of each need's words a text speaks to: { curiosity: 1, social: 2, ... }. */
export const driveAffinity = (text: string): Readonly<Record<DriveName, number>> => {
  const tokens = new Set(wordsOf(text))
  const affinity = {} as Record<DriveName, number>
  for (const name of DRIVE_NAMES) affinity[name] = DRIVE_WORDS[name].filter((word) => tokens.has(word)).length
  return affinity
}

/**
 * How relevant a goal is to how I feel: the drive levels it speaks to,
 * weighted by how many of its words each one has. A goal that names no need
 * is neutral - as relevant as an average need.
 */
export const driveRelevance = (text: string, drives: DriveLevels): number => {
  const affinity = driveAffinity(text)
  let words = 0
  let weighted = 0
  for (const name of DRIVE_NAMES) {
    words += affinity[name]
    weighted += affinity[name] * drives[name]
  }
  if (words === 0) {
    return DRIVE_NAMES.reduce((sum, name) => sum + drives[name], 0) / DRIVE_NAMES.length
  }
  return clamp01(weighted / words)
}

/** How long neglect takes to feel urgent: urgency is ~0.63 of the way there. */
export const URGENCY_HORIZON_MS = 5 * 60_000
/** How long a goal takes to lose half of what makes it novel. */
export const NOVELTY_HALF_LIFE_MS = 10 * 60_000
/** A goal is unmet from the moment it exists: urgency starts here, not at 0. */
export const MIN_URGENCY = 0.25
/** Even a long-familiar goal keeps some freshness: novelty never reaches 0. */
export const NOVELTY_FLOOR = 0.5
/** How many beats one focus may be held before it starts to feel stale. */
export const STAGNATION_BEATS = 4
/** Past that, a stale focus loses half of its remaining grip every this many beats. */
export const FATIGUE_HALF_LIFE_BEATS = STAGNATION_BEATS

/** How much a fully overrun waking state thins the grip on the carried goal. */
export const WAKE_EFFORT_ATTENTION = 0.5

/**
 * How much a focus held for this many beats still grips me: whole while it is
 * fresh, then halving with every further half-life. Holding one thing forever
 * cannot outrank a livelier goal forever - but a stale goal is still preferred
 * on a tie, and moving attention never closes it.
 */
export const gripOf = (focusStreak: number): number =>
  focusStreak <= STAGNATION_BEATS ? 1 : 0.5 ** ((focusStreak - STAGNATION_BEATS) / FATIGUE_HALF_LIFE_BEATS)

/** Milliseconds since an ISO timestamp, never negative; an unreadable one is no time at all. */
const elapsed = (from: string, at: Date): number => {
  const ms = at.getTime() - Date.parse(from)
  return Number.isFinite(ms) ? Math.max(0, ms) : 0
}

/** How much a goal claims attention by having waited: saturating with neglect. */
export const urgencyOf = (thread: Thread, at: Date): number => {
  const waited = elapsed(thread.lastTouched, at)
  return MIN_URGENCY + (1 - MIN_URGENCY) * (1 - Math.exp(-waited / URGENCY_HORIZON_MS))
}

/** How fresh a goal still is: decaying with its age, never below the floor. */
export const noveltyOf = (thread: Thread, at: Date): number => {
  const age = elapsed(thread.createdAt, at)
  return NOVELTY_FLOOR + (1 - NOVELTY_FLOOR) * 0.5 ** (age / NOVELTY_HALF_LIFE_MS)
}

/** One goal with the factors that made it more or less alive. */
export interface GoalScore {
  readonly thread: Thread
  readonly relevance: number
  readonly urgency: number
  readonly novelty: number
  readonly score: number
}

/** Score one goal by drive relevance × urgency × novelty. */
export const scoreGoal = (
  thread: Thread,
  drives: DriveLevels,
  at: Date,
  relevanceOverride?: number,
): GoalScore => {
  const relevance =
    relevanceOverride === undefined
      ? driveRelevance(`${thread.title} ${thread.summary}`, drives)
      : clamp01(relevanceOverride)
  const urgency = urgencyOf(thread, at)
  const novelty = noveltyOf(thread, at)
  return { thread, relevance, urgency, novelty, score: relevance * urgency * novelty }
}

/** Every goal, most alive first; equally alive goals keep their given order. */
export const rankGoals = (
  goals: readonly Thread[],
  drives: DriveLevels,
  at: Date,
  relevanceOverrides?: Readonly<Record<string, number>>,
): readonly GoalScore[] =>
  goals
    .map((goal) => scoreGoal(goal, drives, at, relevanceOverrides?.[goal.id]))
    .sort((a, b) => b.score - a.score)

/** A word this short, or this common, says nothing about what a text is about. */
const contentWords = (text: string): ReadonlySet<string> =>
  new Set(wordsOf(text).filter((word) => word.length > 2 && !STOPWORDS.has(word)))

/** How many meaningful words two texts share. */
export const sharedWords = (left: string, right: string): number => {
  const a = contentWords(left)
  const b = contentWords(right)
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared
}

/**
 * How much an input speaks to a need I am burning with: the loudest drive it
 * names. Until the subconscious judges salience, this is the heuristic - what
 * interrupts me is what hits a need that is already screaming.
 */
export const salienceOf = (input: string, drives: DriveLevels): number => {
  const affinity = driveAffinity(input)
  let salience = 0
  for (const name of DRIVE_NAMES) if (affinity[name] > 0) salience = Math.max(salience, drives[name])
  return salience
}

/** An input is worth interrupting for at this drive level and above. */
export const PREEMPT_SALIENCE = 0.6

/** An input that cut in, and the goal it pulled attention to (if any). */
export interface Interruption {
  readonly input: string
  readonly salience: number
  readonly goal: Thread | null
}

/** The most salient input, if any is worth interrupting for; it points at the goal it speaks to. */
export const interruptionOf = (
  inbox: readonly string[],
  ranked: readonly GoalScore[],
  drives: DriveLevels,
): Interruption | null => {
  let best: Interruption | null = null
  for (const input of inbox) {
    const salience = salienceOf(input, drives)
    if (salience < PREEMPT_SALIENCE) continue
    if (best !== null && salience <= best.salience) continue
    const goal =
      ranked.find((entry) => sharedWords(`${entry.thread.title} ${entry.thread.summary}`, input) > 0)?.thread ?? null
    best = { input, salience, goal }
  }
  return best
}

/** What this tick is attending to, and why. */
export interface Attention {
  /** What I attend to this tick: my carried goal, the best goal, or what an input pulled me to. */
  readonly focus: Thread | null
  /** The goal I held before this tick, untouched by an interruption. */
  readonly carried: Thread | null
  /** Every open goal, most alive first. */
  readonly ranked: readonly GoalScore[]
  readonly interruption: Interruption | null
}

export interface AttendInput {
  readonly goals: readonly Thread[]
  readonly drives: DriveLevels
  readonly at: Date
  /** The goal I was attending to when I last rested. */
  readonly carried?: Thread | null
  /** How many consecutive beats the carried goal has been held; past the threshold its grip decays. */
  readonly focusStreak?: number
  /** What woke this tick, in order. */
  readonly inbox?: readonly string[]
  /** Optional 0..1 drive relevance scores by thread id (from Snap). */
  readonly relevanceOverrides?: Readonly<Record<string, number>>
  /** How far staying awake has overrun the light, 0..1: fatigue thins the grip on a carried goal. */
  readonly wakeEffort?: number
}

/** The carried goal while its grip holds, else the liveliest goal that is not it. */
const heldFocus = (
  carried: Thread,
  ranked: readonly GoalScore[],
  focusStreak: number,
  wakeEffort = 0,
): Thread => {
  const grip = gripOf(focusStreak) * (1 - clamp01(wakeEffort) * WAKE_EFFORT_ATTENTION)
  if (grip === 1) return carried
  const carriedScore = ranked.find((entry) => entry.thread.id === carried.id)?.score ?? 0
  const livelier = ranked.find((entry) => entry.thread.id !== carried.id)
  return livelier !== undefined && livelier.score > carriedScore * grip ? livelier.thread : carried
}

/**
 * Attend: rank the goals and settle what this tick's focus is.
 *
 * A carried goal that is still open keeps the focus - intention persists until
 * it is completed or abandoned, not merely until something else looks shinier.
 * But a focus held too long goes stale: past STAGNATION_BEATS its pull decays
 * exponentially, and a fresher goal can take attention while the old goal
 * stays open where it was. A high-salience input cuts in: attention goes to the
 * goal it speaks to (or, if it is about nothing I carry, to the input itself
 * for this tick), while my carried goal waits where it was.
 */
export const attend = (input: AttendInput): Attention => {
  const ranked = rankGoals(input.goals, input.drives, input.at, input.relevanceOverrides)
  const carried =
    input.carried === undefined || input.carried === null
      ? null
      : (input.goals.find((goal) => goal.id === input.carried?.id) ?? null)
  const interruption = interruptionOf(input.inbox ?? [], ranked, input.drives)
  const focus =
    interruption !== null
      ? interruption.goal
      : carried === null
        ? (ranked[0]?.thread ?? null)
        : heldFocus(carried, ranked, input.focusStreak ?? 0, input.wakeEffort)
  return { focus, carried, ranked, interruption }
}

/**
 * An open loop filing just added, as the tick's projected view sees it before
 * the store has opened it: a thread without an id, since no row exists yet.
 * Reading `id` is always undefined - never a fabricated reference - and the
 * commit finds the loop by title once it is real.
 */
export interface PendingThread {
  readonly pending: true
  readonly id?: undefined
  readonly title: string
  readonly summary: string
}

/** An open loop as the projected view sees it: one already stored, or one just added. */
export type ProjectedThread = Thread | PendingThread

export interface NextFocusInput {
  /** The goal this tick had in focus; an interrupted tick hands back what it carried. */
  readonly attended: Thread | null
  /** The open loop chosen by autonomic filing, if any: stored, or just added. */
  readonly chosenFocus?: ProjectedThread | null
  /** The goals still open after the turn. */
  readonly goals: readonly Thread[]
  readonly drives: DriveLevels
  readonly at: Date
}

/**
 * What I carry into the next tick: what filing chose, else the goal I was
 * attending if it is still open, else the best remaining goal. A just-added
 * loop is carried provisionally until its commit gives it a real id.
 */
export const nextFocus = (input: NextFocusInput): ProjectedThread | null => {
  if (input.chosenFocus !== undefined && input.chosenFocus !== null) return input.chosenFocus
  const stillOpen = input.goals.find((goal) => goal.id === input.attended?.id)
  return stillOpen ?? rankGoals(input.goals, input.drives, input.at)[0]?.thread ?? null
}
