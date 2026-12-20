/**
 * Breathing: the adaptive heartbeat.
 *
 * Vigil is never called - it lives on a heartbeat. How fast that heartbeat runs
 * is not fixed: fresh input wakes it at once (with a small floor so it cannot
 * spin), and while nothing happens the pause stretches out toward a ceiling, so
 * silence costs little. The rhythm is counted in local beats - one wait, one
 * beat - not in wall time, and it is remembered across restarts.
 *
 * Everything here is pure: the heartbeat loop supplies the beats and the
 * inputs, and this module says how long to wait before the next one.
 */

import { clamp } from "../../../shared/text"

/** How fast the autonomic heartbeat should run next, chosen by Snap. */
export type BreathPace = "eager" | "steady" | "quiet"

/** The rhythm's shape, in milliseconds. */
export interface BreathConfig {
  /** Where a fresh breath starts: ten seconds. */
  readonly baseMs: number
  /** The shortest wait, used when input arrives: five seconds. */
  readonly floorMs: number
  /** The longest an idle wait stretches to: twenty seconds. */
  readonly ceilingMs: number
  /** How much one idle beat multiplies the wait by. */
  readonly growth: number
  /** The wait each pace targets, before clamping to [floorMs, ceilingMs]. */
  readonly paceMs: Readonly<Record<BreathPace, number>>
  /** Tokens/compute the day allows. */
  readonly dailyBudget: number
  /** What one beat is charged when its tick cannot report its real token usage. */
  readonly costPerTick: number
  /** The longest the wait may stretch when the budget is exhausted, as a multiple. */
  readonly maxThrottle: number
  /**
   * End the day's life once the daily budget is spent, instead of only
   * throttling. Off by default: an exhausted day is normally lived slower,
   * never stopped. The budget is whatever the operator counts - tokens or
   * their dollar equivalent - so this is the one opt-in hard stop for both.
   */
  readonly hardStop?: boolean
}

export const defaultBreathConfig: BreathConfig = {
  baseMs: 10_000,
  floorMs: 5_000,
  ceilingMs: 20_000,
  growth: 1.5,
  paceMs: { eager: 8_000, steady: 20_000, quiet: 20_000 },
  dailyBudget: 1_000_000,
  costPerTick: 1_000,
  maxThrottle: 5,
  hardStop: false,
}

/**
 * The configured target for one pace. A missing or unreadable value falls back
 * to the default target, so a hand-rolled config can never stop the rhythm.
 */
const paceMsOf = (config: BreathConfig, pace: BreathPace): number => {
  const target = config.paceMs?.[pace]
  return typeof target === "number" && finite(target) && target > 0
    ? target
    : defaultBreathConfig.paceMs[pace]
}

/**
 * Apply Snap's chosen pace to the breath interval, clamped to
 * [floorMs, ceilingMs]. The pace is explicit: the next idle beat holds it
 * instead of stretching it (see `paced`).
 */
export const applyPace = (breath: Breath, pace: BreathPace, config: BreathConfig = defaultBreathConfig): Breath => {
  const { floorMs, ceilingMs } = rhythm(config)
  return {
    ...breath,
    intervalMs: Math.round(clamp(paceMsOf(config, pace), floorMs, ceilingMs)),
    paced: true,
  }
}

/**
 * One breath of the heartbeat: how long to wait before the next beat, how many
 * beats in a row passed without input, and which day's budget this is.
 */
export interface Breath {
  /** The wait before the next beat, in milliseconds. */
  readonly intervalMs: number
  /** Consecutive beats that waited their whole interval with nothing arriving. */
  readonly idleBeats: number
  /** The local day this breath belongs to, `YYYY-MM-DD`; the budget resets with it. */
  readonly day: string
  /** Tokens/compute spent today. */
  readonly spent: number
  /**
   * The interval was just set explicitly by a pace, so the next idle beat
   * holds it instead of stretching it. Transient: a restart resumes the rhythm
   * without it.
   */
  readonly paced?: boolean
}

const finite = (value: number): boolean => Number.isFinite(value)

const rhythm = (config: BreathConfig): BreathConfig => ({
  baseMs: Math.max(1, config.baseMs),
  floorMs: Math.max(1, config.floorMs),
  ceilingMs: Math.max(config.floorMs, config.ceilingMs),
  growth: Math.max(1, config.growth),
  paceMs: config.paceMs,
  dailyBudget: config.dailyBudget,
  costPerTick: config.costPerTick,
  maxThrottle: Math.max(1, config.maxThrottle),
  hardStop: config.hardStop,
})

/** The first breath of a life: the base interval, nothing idled, nothing spent. */
export const firstBreath = (day: string, config: BreathConfig = defaultBreathConfig): Breath => ({
  intervalMs: rhythm(config).baseMs,
  idleBeats: 0,
  day,
  spent: 0,
})

/**
 * Something arrived. Come down to the floor at once - input is worth reacting
 * to now - and forget how long I had been idling.
 */
export const arrive = (breath: Breath, config: BreathConfig = defaultBreathConfig): Breath => ({
  ...breath,
  intervalMs: rhythm(config).floorMs,
  idleBeats: 0,
  paced: false,
})

/**
 * A beat passed with nothing new. The wait stretches toward the ceiling: the
 * quieter the world, the cheaper my attention. The one exception is a pace
 * that was just set explicitly - it is a decision, not an accident of idling,
 * so the first idle beat after it holds the pace before growth resumes.
 */
export const idle = (breath: Breath, config: BreathConfig = defaultBreathConfig): Breath => {
  const shape = rhythm(config)
  const interval = finite(breath.intervalMs) ? breath.intervalMs : shape.baseMs
  const idleBeats = finite(breath.idleBeats) ? breath.idleBeats : 0
  const held = breath.paced === true
  return {
    ...breath,
    intervalMs: held
      ? clamp(interval, shape.floorMs, shape.ceilingMs)
      : clamp(interval * shape.growth, shape.floorMs, shape.ceilingMs),
    idleBeats: idleBeats + 1,
    paced: false,
  }
}

/**
 * Charge the day's budget. Spending on a new day starts the budget over, so a
 * long silence (or a restart) never carries yesterday's exhaustion into today.
 * An unreadable or negative amount costs nothing.
 */
export const spend = (
  breath: Breath,
  amount: number,
  day: string = breath.day,
): Breath => {
  const carried = breath.day === day ? breath.spent : 0
  const cost = finite(amount) ? Math.max(0, amount) : 0
  return { ...breath, day, spent: (finite(carried) ? Math.max(0, carried) : 0) + cost }
}

/**
 * The energy drive: how much of today's budget is left, 1 when full and 0 when
 * exhausted. Consumed budget lowers it; with no budget at all there is nothing
 * to throttle, so it stays full.
 */
export const energyOf = (breath: Breath, config: BreathConfig = defaultBreathConfig): number => {
  const budget = config.dailyBudget
  if (!(budget > 0) || !finite(budget)) return 1
  const spent = finite(breath.spent) ? Math.max(0, breath.spent) : 0
  return clamp(1 - spent / budget, 0, 1)
}

/**
 * The same budget as a felt need - 0 content, 1 exhausted - which is the
 * direction the drives record speaks: the less energy left, the louder it is.
 */
export const energyNeedOf = (breath: Breath, config: BreathConfig = defaultBreathConfig): number =>
  1 - energyOf(breath, config)

/**
 * Whether the day's hard stop is reached: it is configured, and the budget is
 * spent. Off by default, so an exhausted day is lived slower, never stopped.
 */
export const hardStopReached = (breath: Breath, config: BreathConfig = defaultBreathConfig): boolean =>
  config.hardStop === true && energyOf(breath, config) <= 0

/**
 * How long to actually wait before the next beat: the rhythm's interval,
 * divided by the energy left. Half the budget means half the pace; an
 * exhausted budget waits `maxThrottle` times as long. This is how Vigil
 * throttles itself instead of crashing into a limit.
 */
export const intervalOf = (breath: Breath, config: BreathConfig = defaultBreathConfig): number => {
  const shape = rhythm(config)
  const interval = clamp(
    finite(breath.intervalMs) ? breath.intervalMs : shape.baseMs,
    shape.floorMs,
    shape.ceilingMs,
  )
  const energy = energyOf(breath, config)
  const throttle = Math.min(shape.maxThrottle, energy > 0 ? 1 / energy : shape.maxThrottle)
  return Math.round(Math.max(shape.floorMs, interval * throttle))
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null

/**
 * Waking again: what a restart resumes.
 *
 * The rhythm is kept - an idle stretch stays long, a quick reaction stays
 * quick - but only within the sane range, so no saved value can make the
 * heartbeat spin or sleep for hours. The budget is only trusted for the day it
 * was counted on: a restart on a new day starts it over, and a corrupt record
 * is simply a first breath.
 */
export const restoreBreath = (
  saved: unknown,
  day: string,
  config: BreathConfig = defaultBreathConfig,
): Breath => {
  const shape = rhythm(config)
  if (!isRecord(saved)) return firstBreath(day, config)

  const intervalMs =
    typeof saved.intervalMs === "number" && finite(saved.intervalMs)
      ? clamp(saved.intervalMs, shape.floorMs, shape.ceilingMs)
      : shape.baseMs
  const idleBeats =
    typeof saved.idleBeats === "number" && finite(saved.idleBeats)
      ? Math.max(0, Math.floor(saved.idleBeats))
      : 0
  const spent =
    saved.day === day && typeof saved.spent === "number" && finite(saved.spent)
      ? Math.max(0, saved.spent)
      : 0

  return { intervalMs, idleBeats, day, spent }
}

/** A breath as it is saved between lives. */
export const encodeBreath = (breath: Breath): string => JSON.stringify(breath)

/** Read a saved breath back; anything unreadable is nothing saved. */
export const decodeBreath = (text: string | null): unknown => {
  if (text === null) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}
