/**
 * Intrinsic time: every tick carries it, nothing has to be discovered.
 *
 * Two clocks run at once - the world's beats, which the operator can pause or
 * fast-forward, and the room's local beats, one per lived tick. Their difference
 * against the life record is lost time: "I am 1,000 beats old but lived 700".
 */
export interface Moment {
  readonly worldBeat: number
  readonly localBeat: number
  /** Wall clock, ISO timestamp. */
  readonly wall: string
  /** `YYYY-MM-DD`, the day this moment falls on. */
  readonly day: string
  /** World beats since birth. */
  readonly existedBeats: number
  /** Ticks actually experienced. */
  readonly livedTicks: number
}

/** Beats I existed through without living them (restarts, pauses). */
export const lostTime = (moment: Moment): number =>
  Math.max(0, moment.existedBeats - moment.livedTicks)

export interface MomentInput {
  readonly worldBeat: number
  readonly localBeat: number
  readonly wall: Date
  /** Defaults to the world beat. */
  readonly existedBeats?: number
  /** Defaults to the local beat. */
  readonly livedTicks?: number
}

export const momentAt = (input: MomentInput): Moment => ({
  worldBeat: input.worldBeat,
  localBeat: input.localBeat,
  wall: input.wall.toISOString(),
  day: input.wall.toISOString().slice(0, 10),
  existedBeats: input.existedBeats ?? input.worldBeat,
  livedTicks: input.livedTicks ?? input.localBeat,
})
