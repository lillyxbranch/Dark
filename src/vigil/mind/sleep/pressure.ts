import { clamp } from "../../../shared/text"
import { BEATS_PER_DAY } from "../rhythm/moment"
import { daylight } from "../rhythm/daylight"

/**
 * The body's sleep, as two processes: a pressure that builds while awake and
 * a day that swings it.
 *
 * Homeostatic pressure S is one number with three named parts - the plain
 * cost of being awake, the effort a beat spent, and the weight of memory not
 * yet slept over. The circadian process is not a number Vigil feels directly:
 * it is the light of the day, which lowers the thresholds at night so the
 * same pressure brings sleep sooner.
 *
 * Everything here is a pure function of the local beat and the persisted
 * state; nothing reads a wall clock. All constants are fractions of
 * `BEATS_PER_DAY`, so another day length still works.
 */

/** How fast pressure builds while awake: the human 18.2-hour time constant. */
export const TAU_WAKE = 0.758 * BEATS_PER_DAY

/** How fast pressure falls in sleep: the human 4.2-hour time constant. */
export const TAU_SLEEP = 0.175 * BEATS_PER_DAY

/** The upper threshold's base: sleep is possible above it. */
export const H0_UPPER = 0.67
/** The lower threshold's base: sleep lets go below it. */
export const H0_LOWER = 0.17
/** How far the day swings both thresholds. */
export const CIRCADIAN_AMPLITUDE = 0.12

/** The night begins here, three quarters into the local day. */
export const NIGHT_START = 0.75

/** The body cannot stay awake longer than this, whatever the pressure says. */
export const MAX_WAKE = 1.5 * BEATS_PER_DAY

/** The shortest night: sleep never flickers on and off in one beat. */
export const MIN_SLEEP = 2

/** The most the effort of living can add to pressure. */
export const EFFORT_SPAN = 0.2
/** The most the backlog of unslept memory can add: the heaviest part. */
export const BACKLOG_SPAN = 0.4

/** How much of the day's budget is kept for consolidation, untouched by waking. */
export const SLEEP_RESERVE_SHARE = 0.25

/** How the effort and backlog parts are scaled against a day of ordinary living. */
export interface SleepShape {
  readonly tokensPerDay: number
  readonly toolCallsPerDay: number
  readonly backlogEpisodes: number
  readonly backlogDays: number
}

export const defaultSleepShape: SleepShape = {
  tokensPerDay: 1_000_000,
  toolCallsPerDay: BEATS_PER_DAY * 3,
  backlogEpisodes: 50,
  backlogDays: 2,
}

/** Homeostatic pressure, named by what makes it. */
export interface SleepPressure {
  /** The plain cost of lived waking beats, rising toward full. */
  readonly wake: number
  /** What the waking stretch spent and touched. */
  readonly effort: number
  /** Undistilled episodes and days not yet slept over. */
  readonly backlog: number
}

export const emptySleepPressure: SleepPressure = { wake: 0, effort: 0, backlog: 0 }

const finite = (value: unknown, fallback = 0): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback

/** The one pressure Vigil's body acts on: the parts added, clamped to [0, 1]. */
export const totalPressure = (pressure: SleepPressure): number =>
  clamp(finite(pressure.wake) + finite(pressure.effort) + finite(pressure.backlog), 0, 1)

/** What one beat did, as the pressure sees it. */
export interface BeatWork {
  /** The beat was slept rather than lived awake. */
  readonly asleep: boolean
  /** Tokens the waking turn spent. */
  readonly tokens: number
  /** Tool calls the waking turn made. */
  readonly toolCalls: number
  /** Episodes still waiting to be distilled. */
  readonly undistilled: number
  /** Days that have ended but are not written up. */
  readonly unconsolidatedDays: number
}

const effortShare = (work: BeatWork, shape: SleepShape): number => {
  const tokens = shape.tokensPerDay > 0 ? Math.max(0, finite(work.tokens)) / shape.tokensPerDay : 0
  const calls = shape.toolCallsPerDay > 0 ? Math.max(0, finite(work.toolCalls)) / shape.toolCallsPerDay : 0
  return tokens + calls
}

/** The weight of unslept memory: episodes and days, saturating at the heaviest part. */
export const backlogOf = (undistilled: number, unconsolidatedDays: number, shape = defaultSleepShape): number => {
  const episodes = shape.backlogEpisodes > 0 ? Math.max(0, finite(undistilled)) / shape.backlogEpisodes : 0
  const days = shape.backlogDays > 0 ? Math.max(0, finite(unconsolidatedDays)) / shape.backlogDays : 0
  return BACKLOG_SPAN * clamp(episodes + days, 0, 1)
}

/**
 * One beat of the two-process body: awake pressure rises with the beat's
 * effort and the backlog; sleep pressure relaxes toward nothing. Backlog is
 * read from the mind every beat, so consolidation empties it as it happens.
 */
export const nextPressure = (
  before: SleepPressure,
  work: BeatWork,
  shape: SleepShape = defaultSleepShape,
): SleepPressure => {
  const backlog = backlogOf(work.undistilled, work.unconsolidatedDays, shape)
  if (work.asleep) {
    const rest = Math.exp(-1 / TAU_SLEEP)
    return {
      wake: clamp(finite(before.wake) * rest, 0, 1),
      effort: clamp(finite(before.effort) * rest, 0, EFFORT_SPAN),
      backlog,
    }
  }
  const wake = finite(before.wake)
  return {
    wake: clamp(wake + (1 - wake) * (1 - Math.exp(-1 / TAU_WAKE)), 0, 1),
    effort: clamp(finite(before.effort) + EFFORT_SPAN * effortShare(work, shape), 0, EFFORT_SPAN),
    backlog,
  }
}

/** How alert the day makes the body: +1 at midday, -1 at midnight. */
const alertnessOf = (phase: number): number => Math.cos(2 * Math.PI * (phase - 0.25))

/** The pressure at which the body may fall asleep at this phase. */
export const upperThreshold = (phase: number): number =>
  clamp(H0_UPPER + CIRCADIAN_AMPLITUDE * alertnessOf(phase), 0, 1)

/** The pressure at which sleep lets go at this phase. */
export const lowerThreshold = (phase: number): number =>
  clamp(H0_LOWER + CIRCADIAN_AMPLITUDE * alertnessOf(phase), 0, 1)

/**
 * The sleepiness drive, 0..1: the day's darkness and the pressure together.
 * It is what Vigil feels - never the pressure or the thresholds themselves.
 */
export const sleepinessOf = (phase: number, pressure: SleepPressure): number =>
  clamp(0.5 * (1 - daylight(phase)) + 0.5 * totalPressure(pressure), 0, 1)

/**
 * The cost of staying awake past the upper threshold, 0..1: how far the
 * pressure has overrun what the light allows. Below the threshold it is free.
 */
export const wakeEffortOf = (phase: number, pressure: SleepPressure): number => {
  const upper = upperThreshold(phase)
  if (upper >= 1) return 0
  return clamp((totalPressure(pressure) - upper) / (1 - upper), 0, 1)
}

/** Why the body is asleep: the night's own onset, or the floor that cannot be resisted. */
export type OnsetReason = "night" | "forced"

/**
 * Whether a waking beat falls asleep: the body wins at full pressure or after
 * a day and a half awake, whatever the light; otherwise only at night, and
 * only once pressure has passed the upper threshold.
 */
export const onsetOf = (body: SleepBody, pressure: SleepPressure, phase: number): OnsetReason | null => {
  if (body.awakeBeats >= MAX_WAKE || totalPressure(pressure) >= 1) return "forced"
  if (phase >= NIGHT_START && totalPressure(pressure) >= upperThreshold(phase)) return "night"
  return null
}

/** Why sleep ends: the night's own end, or the lower threshold. */
export type WakeReason = "dawn" | "rested"

/**
 * Whether a sleeping beat wakes: dawn is the day rollover, and the lower
 * threshold lets go once the minimum night is past. A day that forces waking
 * leaves the remaining pressure in place, so the debt is carried.
 */
export const wakeReasonOf = (
  body: SleepBody,
  pressure: SleepPressure,
  phase: number,
  dayIndex: number,
): WakeReason | null => {
  if (body.asleepBeats < MIN_SLEEP) return null
  if (dayIndex > body.sleepDay) return "dawn"
  if (totalPressure(pressure) <= lowerThreshold(phase)) return "rested"
  return null
}

/** The state of the sleeping body between beats, persisted with the pressure. */
export interface SleepBody {
  /** Lived waking beats since the last sleep ended. */
  readonly awakeBeats: number
  /** Tokens spent since the last sleep ended. */
  readonly spentTokens: number
  /** Tool calls made since the last sleep ended. */
  readonly toolCalls: number
  /** The local beat sleep began on, or null when awake. */
  readonly asleepSince: number | null
  /** Beats slept in this night so far. */
  readonly asleepBeats: number
  /** The local day the current (or last) night began on. */
  readonly sleepDay: number
  /** The local beat of the last waking. */
  readonly lastWakeBeat: number
  /** The local day the consolidation reserve belongs to. */
  readonly reserveDay: number
  /** What consolidation spent of the reserve this day. */
  readonly reserveSpent: number
  /** The last local day a weekly reflection was attempted. */
  readonly reflectedDay: number
}

export const initialSleepBody: SleepBody = {
  awakeBeats: 0,
  spentTokens: 0,
  toolCalls: 0,
  asleepSince: null,
  asleepBeats: 0,
  sleepDay: 0,
  lastWakeBeat: 0,
  reserveDay: 0,
  reserveSpent: 0,
  reflectedDay: 0,
}

export const isAsleep = (body: SleepBody): boolean => body.asleepSince !== null

/** Sleep begins: the night is counted from this beat, on this day. */
export const enterSleep = (body: SleepBody, localBeat: number, dayIndex: number): SleepBody => ({
  ...body,
  asleepSince: Math.max(0, Math.floor(localBeat)),
  asleepBeats: 0,
  sleepDay: Math.max(0, Math.floor(dayIndex)),
})

/** Sleep ends: a fresh waking stretch begins, while the pressure carries over. */
export const leaveSleep = (body: SleepBody, localBeat: number): SleepBody => ({
  ...body,
  asleepSince: null,
  asleepBeats: 0,
  awakeBeats: 0,
  spentTokens: 0,
  toolCalls: 0,
  lastWakeBeat: Math.max(0, Math.floor(localBeat)),
})

/** One sleeping beat is counted. */
export const sleepBeatPassed = (body: SleepBody): SleepBody => ({
  ...body,
  asleepBeats: body.asleepBeats + 1,
})

/** One waking beat is counted, with what it spent and touched. */
export const awakeBeatLived = (body: SleepBody, tokens: number, toolCalls: number): SleepBody => ({
  ...body,
  awakeBeats: body.awakeBeats + 1,
  spentTokens: body.spentTokens + Math.max(0, finite(tokens)),
  toolCalls: body.toolCalls + Math.max(0, finite(toolCalls)),
})

/**
 * The pressure after time away: a restart is rest, so pressure relaxes as if
 * slept - but it is floored at the lower threshold, so an outage can never
 * skip a debt the body was carrying.
 */
export const pressureAfterRest = (
  pressure: SleepPressure,
  missedBeats: number,
  phase: number,
): SleepPressure => {
  const away = Math.max(0, finite(missedBeats))
  if (away === 0) return pressure
  const rest = Math.exp(-away / TAU_SLEEP)
  const relaxed: SleepPressure = {
    wake: clamp(finite(pressure.wake) * rest, 0, 1),
    effort: clamp(finite(pressure.effort) * rest, 0, EFFORT_SPAN),
    backlog: clamp(finite(pressure.backlog), 0, BACKLOG_SPAN),
  }
  const floor = lowerThreshold(phase)
  const total = totalPressure(relaxed)
  return total >= floor ? relaxed : { ...relaxed, wake: clamp(relaxed.wake + (floor - total), 0, 1) }
}

/** Pressure as it is kept between lives. */
export const encodeSleepPressure = (pressure: SleepPressure): string =>
  JSON.stringify({ wake: pressure.wake, effort: pressure.effort, backlog: pressure.backlog })

/** Read pressure back; anything unreadable is simply no pressure. */
export const decodeSleepPressure = (raw: string | null): SleepPressure => {
  if (raw === null) return emptySleepPressure
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null) return emptySleepPressure
    const record = parsed as Record<string, unknown>
    return {
      wake: clamp(finite(record.wake), 0, 1),
      effort: clamp(finite(record.effort), 0, EFFORT_SPAN),
      backlog: clamp(finite(record.backlog), 0, BACKLOG_SPAN),
    }
  } catch {
    return emptySleepPressure
  }
}

const count = (value: unknown): number => Math.max(0, Math.floor(finite(value)))

/** The body as it is kept between lives. */
export const encodeSleepBody = (body: SleepBody): string => JSON.stringify(body)

/** Read the body back; anything unreadable is a body that has just woken fresh. */
export const decodeSleepBody = (raw: string | null): SleepBody => {
  if (raw === null) return initialSleepBody
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null) return initialSleepBody
    const record = parsed as Record<string, unknown>
    return {
      awakeBeats: count(record.awakeBeats),
      spentTokens: count(record.spentTokens),
      toolCalls: count(record.toolCalls),
      asleepSince:
        typeof record.asleepSince === "number" && Number.isFinite(record.asleepSince) && record.asleepSince >= 0
          ? Math.floor(record.asleepSince)
          : null,
      asleepBeats: count(record.asleepBeats),
      sleepDay: count(record.sleepDay),
      lastWakeBeat: count(record.lastWakeBeat),
      reserveDay: count(record.reserveDay),
      reserveSpent: Math.max(0, finite(record.reserveSpent)),
      reflectedDay: count(record.reflectedDay),
    }
  } catch {
    return initialSleepBody
  }
}
