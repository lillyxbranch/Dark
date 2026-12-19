import { DRIVE_NAMES, type DriveLevels, type DriveName } from "../self/identity"

/** How much one action takes off which needs, as a share of what remains. */
export type Satisfaction = Partial<Record<DriveName, number>>

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/**
 * How fast each need builds while it goes unmet: the share of the remaining
 * gap it closes per minute of world time. Curiosity is the quickest itch;
 * survival is slow to alarm.
 */
export const DRIFT_PER_MINUTE: Readonly<Record<(typeof DRIVE_NAMES)[number], number>> = {
  survival: 0.01,
  energy: 0.02,
  curiosity: 0.05,
  coherence: 0.02,
  social: 0.03,
}

const MS_PER_MINUTE = 60_000

/**
 * Let time pass over how I feel.
 *
 * Every drive moves toward 1 - a need left unmet grows - by an exponential
 * approach: fast when it is low, slower as it nears 1, never past it. Negative
 * elapsed time (a clock that jumped backwards) is treated as no time at all.
 */
export const drift = (levels: DriveLevels, elapsedMs: number): DriveLevels => {
  // An unreadable elapsed time (a corrupt timestamp) is no time at all;
  // an infinite one saturates every need.
  const minutes = Number.isNaN(elapsedMs) ? 0 : Math.max(0, elapsedMs) / MS_PER_MINUTE
  const next = {} as Record<(typeof DRIVE_NAMES)[number], number>
  for (const name of DRIVE_NAMES) {
    const level = levels[name]
    next[name] = clamp(level + (1 - level) * (1 - Math.exp(-DRIFT_PER_MINUTE[name] * minutes)), 0, 1)
  }
  return next
}

/**
 * Take the edge off my needs.
 *
 * A satisfaction of `amount` removes that share of what is left of the drive:
 * half the remaining need for 0.5, all of it for 1. Amounts are clamped to
 * 0..1, so relief can never raise a drive or push it below 0.
 */
export const satisfy = (levels: DriveLevels, relief: Satisfaction): DriveLevels => {
  const next = { ...levels }
  for (const name of DRIVE_NAMES) {
    const amount = clamp(relief[name] ?? 0, 0, 1)
    next[name] = clamp(levels[name] * (1 - amount), 0, 1)
  }
  return next
}

/**
 * Read a persisted drive record back into a full set of levels.
 *
 * Records come from older versions of me, so be forgiving: known drives are
 * clamped into 0..1, missing ones take the fallback, unknown names are dropped.
 */
export const normalizeLevels = (
  persisted: Readonly<Record<string, number>>,
  fallback: DriveLevels,
): DriveLevels => {
  const next = {} as Record<DriveName, number>
  for (const name of DRIVE_NAMES) {
    const level = persisted[name]
    next[name] = clamp(typeof level === "number" && Number.isFinite(level) ? level : fallback[name], 0, 1)
  }
  return next
}

/**
 * A drive as a word for its intensity: 0 is satisfied, 1 is screaming.
 * The numbers stay in the prompt beside these words.
 */
export const feelDrive = (level: number): string => {
  if (level >= 0.8) return "burning"
  if (level >= 0.6) return "aching"
  if (level >= 0.4) return "stirring"
  if (level >= 0.2) return "quiet"
  return "settled"
}

/** What one tick actually did, as far as my feelings are concerned. */
export interface TickActions {
  /** Inputs that came in front of me. */
  readonly perceived: number
  /** Memories that surfaced. */
  readonly recalled: number
  /** Rest left a journal entry; an episode was written. */
  readonly journaled: boolean
  /** Rest left a note to my future self. */
  readonly noted: boolean
  /** Rest named a focus; a thread was attended. */
  readonly focused: boolean
}

/** No single turn can drain a need past this share: relief has diminishing reach. */
export const MAX_RELIEF_PER_TICK = 0.4

/** How much each kind of living takes off which needs. */
export const RELIEF = {
  /** A completed turn is a healthy body and a rested one. */
  finishedTurn: { survival: 0.05, energy: 0.1 },
  /** Each thing that came in front of me is both novelty and contact. */
  perceived: { curiosity: 0.05, social: 0.05 },
  /** Each memory that surfaced is something new to chew on. */
  recalled: { curiosity: 0.05 },
  /** Attending a thread is exploring it. */
  focused: { curiosity: 0.05 },
  /** Integrating an experience protects the mind. */
  journaled: { coherence: 0.1 },
  /** Consolidating a belief protects the mind. */
  noted: { coherence: 0.05 },
} as const satisfies Record<string, Satisfaction>

/**
 * What a tick's living took off my needs.
 *
 * The turn is always finished when this is asked, so survival and energy are
 * always eased a little; everything else is earned by what happened.
 */
export const satisfactionOf = (actions: TickActions): Satisfaction => {
  const relief = {} as Record<DriveName, number>
  for (const name of DRIVE_NAMES) relief[name] = 0
  const add = (satisfaction: Satisfaction, times = 1): void => {
    for (const name of DRIVE_NAMES) relief[name] += (satisfaction[name] ?? 0) * times
  }

  add(RELIEF.finishedTurn)
  add(RELIEF.perceived, actions.perceived)
  add(RELIEF.recalled, actions.recalled)
  if (actions.focused) add(RELIEF.focused)
  if (actions.journaled) add(RELIEF.journaled)
  if (actions.noted) add(RELIEF.noted)

  for (const name of DRIVE_NAMES) relief[name] = Math.min(relief[name], MAX_RELIEF_PER_TICK)
  return relief
}

/** How strongly a change in my needs reads as a feeling; -1..1 is the whole scale. */
const VALENCE_GAIN = 5

/**
 * How an experience felt, from what it did to my needs: relief is pleasant,
 * a need that grew is unpleasant, and the average move sets the intensity.
 * The result is always in -1..1.
 */
export const valenceOf = (before: DriveLevels, after: DriveLevels): number => {
  let sum = 0
  for (const name of DRIVE_NAMES) sum += before[name] - after[name]
  return clamp((sum / DRIVE_NAMES.length) * VALENCE_GAIN, -1, 1)
}
