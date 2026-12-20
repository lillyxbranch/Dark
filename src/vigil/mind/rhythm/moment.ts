/**
 * Intrinsic time: every tick carries it, nothing has to be discovered.
 *
 * Two clocks run at once - the world's beats, which the operator can pause or
 * fast-forward, and the room's local beats, one per lived tick. Their difference
 * against the life record is lost time: "I am 1,000 beats old but lived 700".
 *
 * The day is the local clock's too: I roll over into a new day every
 * `BEATS_PER_DAY` beats I live, never at a wall-clock midnight. The wall time is
 * still carried - it names the date I was born on - but it never decides when
 * my day changes.
 */
export interface Moment {
  readonly worldBeat: number
  readonly localBeat: number
  /** Wall clock, ISO timestamp. */
  readonly wall: string
  /** `YYYY-MM-DD`, the local day this moment falls on. */
  readonly day: string
  /** World beats since birth. */
  readonly existedBeats: number
  /** Ticks actually experienced. */
  readonly livedTicks: number
  /**
   * Lost beats that are news: what grew since the last count announced.
   * Zero once the gap has been spoken, however large the whole gap is.
   */
  readonly lostDelta: number
}

/** Beats I existed through without living them (restarts, pauses). */
export const lostTime = (moment: Moment): number =>
  Math.max(0, moment.existedBeats - moment.livedTicks)

/**
 * How many lived beats make one local day.
 *
 * At the ~30-45s living pace, 48 beats is ~30-40 minutes of continuous life:
 * long enough to feel like a real day, short enough that day pages, quota
 * resets, decay, rehearsal and multi-day weekly reflections actually unfold
 * inside one experiment session.
 */
export const BEATS_PER_DAY = 48

/** Which local day a beat falls on, counted from 0. */
export const localDayIndex = (localBeat: number): number =>
  Number.isFinite(localBeat) ? Math.max(0, Math.floor(localBeat / BEATS_PER_DAY)) : 0

/**
 * The calendar label of a local day: the date I was born on, advanced by whole
 * local days. The wall clock only anchors the first day's name; the count of
 * beats decides which day it is.
 */
export const localDayName = (bornAt: Date | string, localBeat: number): string => {
  const born = typeof bornAt === "string" ? new Date(bornAt) : bornAt
  const anchor = Number.isNaN(born.getTime()) ? new Date(0) : born
  const date = new Date(anchor.getTime())
  date.setUTCDate(date.getUTCDate() + localDayIndex(localBeat))
  return date.toISOString().slice(0, 10)
}

export interface MomentInput {
  readonly worldBeat: number
  readonly localBeat: number
  readonly wall: Date
  /** The date my first local day is named after; defaults to the wall date. */
  readonly bornAt?: Date
  /** Defaults to the world beat. */
  readonly existedBeats?: number
  /** Defaults to the local beat. */
  readonly livedTicks?: number
  /** Lost beats not announced yet; defaults to none. */
  readonly lostDelta?: number
}

export const momentAt = (input: MomentInput): Moment => ({
  worldBeat: input.worldBeat,
  localBeat: input.localBeat,
  wall: input.wall.toISOString(),
  day: localDayName(input.bornAt ?? input.wall, input.localBeat),
  existedBeats: input.existedBeats ?? input.worldBeat,
  livedTicks: input.livedTicks ?? input.localBeat,
  lostDelta: Math.max(0, input.lostDelta ?? 0),
})
