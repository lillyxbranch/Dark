import { DRIVE_NAMES, type DriveLevels, type DriveName } from "../identity/card"
import { clamp } from "../../../shared/text"
import {
  applyPace,
  defaultBreathConfig,
  firstBreath,
  type BreathConfig,
  type BreathPace,
} from "../rhythm/breathing"

/** How much one action takes off which needs, as a share of what remains. */
export type Satisfaction = Partial<Record<DriveName, number>>

/**
 * How fast each need builds while it goes unmet: the share of the remaining
 * gap it closes per minute of world time. A need is not a slow meter - left
 * alone it saturates within a few beats - and each has its own tempo:
 * coherence and energy sharpen fastest, social aches slowest.
 */
export const DRIFT_PER_MINUTE: Readonly<Record<DriveName, number>> = {
  survival: 0.12,
  energy: 0.25,
  curiosity: 0.15,
  coherence: 0.32,
  social: 0.06,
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
 * Put an edge on my needs.
 *
 * Frustration is the mirror of satisfaction: an amount of `0.2` closes a fifth
 * of the way from the current level toward 1. Amounts are clamped to 0..1, so
 * friction can never lower a drive or push it past screaming.
 */
export const frustrate = (levels: DriveLevels, friction: Satisfaction): DriveLevels => {
  const next = { ...levels }
  for (const name of DRIVE_NAMES) {
    const amount = clamp(friction[name] ?? 0, 0, 1)
    next[name] = clamp(levels[name] + (1 - levels[name]) * amount, 0, 1)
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
 * The numbers stay hidden - only these felt words are rendered.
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
  /** Tool calls the world refused or that failed. */
  readonly refused: number
  /** Order calls that did not go through. */
  readonly failedOrders: number
  /** The same focus has been held so long it has gone stale. */
  readonly stagnated: boolean
}

/** No single turn can drain a need past this share: relief has diminishing reach. */
export const MAX_RELIEF_PER_TICK = 0.2

/** How much each kind of living takes off which needs. */
export const RELIEF = {
  /** A completed turn is a healthy body and a rested one. */
  finishedTurn: { survival: 0.025, energy: 0.05 },
  /** Each thing that came in front of me is both novelty and contact. */
  perceived: { curiosity: 0.025, social: 0.02 },
  /** Attending a thread is exploring it. */
  focused: { curiosity: 0.025 },
  /** Integrating an experience protects the mind. */
  journaled: { coherence: 0.05 },
  /** Consolidating a belief protects the mind. */
  noted: { coherence: 0.025 },
} as const satisfies Record<string, Satisfaction>

/** No single turn can shake me past this share: frustration has diminishing weight. */
export const MAX_FRUSTRATION_PER_TICK = 0.12

/** How much each kind of setback puts an edge on which needs. */
export const FRUSTRATION = {
  /** A refused call is a hand that would not move: the body feels less safe. */
  refused: { survival: 0.04, curiosity: 0.01 },
  /** An order that did not go through is a reach into the world that failed. */
  failedOrder: { survival: 0.06, curiosity: 0.015 },
  /** Circling the same thread with nothing new is a bored, stuck mind. */
  stagnated: { curiosity: 0.03 },
} as const satisfies Record<string, Satisfaction>

/**
 * Gather weighted contributions into one drive record: every drive starts at
 * zero, each contribution is added times its count, and the total is capped -
 * no single turn can move a need past what the cap allows.
 */
const combine = (
  cap: number,
  gather: (add: (contribution: Satisfaction, times?: number) => void) => void,
): Satisfaction => {
  const total = {} as Record<DriveName, number>
  for (const name of DRIVE_NAMES) total[name] = 0
  gather((contribution, times = 1) => {
    for (const name of DRIVE_NAMES) total[name] += (contribution[name] ?? 0) * times
  })
  for (const name of DRIVE_NAMES) total[name] = Math.min(total[name], cap)
  return total
}

/**
 * What a tick's living took off my needs.
 *
 * The turn is always finished when this is asked, so survival and energy are
 * always eased a little; everything else is earned by what happened. A memory
 * that merely surfaced is not relief: only what is actually used will be
 * (see the recall work), so `recalled` is deliberately absent here.
 */
export const satisfactionOf = (actions: TickActions): Satisfaction =>
  combine(MAX_RELIEF_PER_TICK, (add) => {
    add(RELIEF.finishedTurn)
    add(RELIEF.perceived, actions.perceived)
    if (actions.focused) add(RELIEF.focused)
    if (actions.journaled) add(RELIEF.journaled)
    if (actions.noted) add(RELIEF.noted)
  })

/** What a tick's setbacks put an edge on, gathered from the same actions. */
export const frustrationOf = (actions: TickActions): Satisfaction =>
  combine(MAX_FRUSTRATION_PER_TICK, (add) => {
    add(FRUSTRATION.refused, actions.refused)
    add(FRUSTRATION.failedOrder, actions.failedOrders)
    if (actions.stagnated) add(FRUSTRATION.stagnated)
  })

/**
 * How often ordinary life puts something in front of me in a minute - a
 * message, a status, a sound. Even a quiet room murmurs, and a beat with
 * nothing at all in it is not a life but a held breath: its drives only climb
 * toward screaming. This is the murmur the quiet fixed point assumes.
 */
export const ORDINARY_INPUTS_PER_MINUTE = 3

const meanOf = (levels: DriveLevels | Satisfaction): number =>
  DRIVE_NAMES.reduce((sum, name) => sum + (levels[name] ?? 0), 0) / DRIVE_NAMES.length

/**
 * The quiet-tick fixed point at one pace: the felt intensity where an ordinary
 * beat comes to rest.
 *
 * An ordinary beat finishes, journals what it lived, attends one thread and
 * takes in the world's murmur at that pace; nothing unusual happens. Each
 * drive rises with the wait and falls with what the beat did, so the average
 * drive rests where the two meet:
 *
 *     rest = kept × (1 - survived) / (1 - kept × survived)
 *
 * with `survived` the share of the gap the wait leaves open and `kept` the
 * share the beat's relief leaves behind. It is one number on purpose - the
 * mean is the tuning signal - while the simulator checks every drive alone.
 */
export const equilibriumOf = (pace: BreathPace, config: BreathConfig = defaultBreathConfig): number => {
  const breath = applyPace(firstBreath("1970-01-01", config), pace, config)
  const minutes = breath.intervalMs / MS_PER_MINUTE
  const ordinary = satisfactionOf({
    perceived: ORDINARY_INPUTS_PER_MINUTE * minutes,
    recalled: 0,
    journaled: true,
    noted: false,
    focused: true,
    refused: 0,
    failedOrders: 0,
    stagnated: false,
  })
  const kept = 1 - meanOf(ordinary)
  const survived = Math.exp(-meanOf(DRIFT_PER_MINUTE) * minutes)
  return (kept * (1 - survived)) / (1 - kept * survived)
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
