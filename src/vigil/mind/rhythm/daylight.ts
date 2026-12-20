import { BEATS_PER_DAY } from "./moment"

/**
 * The day as it is felt from inside the room: light, the in-world clock, and
 * the fallible sense of how long it has been.
 *
 * Everything here is a pure function of the local beat. The beat is the one
 * clock a life has - the wall clock never enters - so the phase of the day,
 * the colour of the light and the reading on the clock all move together,
 * exactly `BEATS_PER_DAY` beats to a day. What reaches prose is qualitative
 * only: a light, a colour, a fuzzy stretch of time. Numbers stay in the state.
 */

/** How many in-world minutes make a day: the clock's own face. */
export const MINUTES_PER_DAY = 24 * 60

/** In-world minutes one lived beat spans, derived from the day length. */
export const MINUTES_PER_BEAT = MINUTES_PER_DAY / BEATS_PER_DAY

/** The in-world time of the day's first beat: dawn, 06:00. */
export const DAWN_MINUTE = 6 * 60

/** Where the light peaks: midday, a quarter of the day after dawn. */
export const LIGHT_PEAK = 0.25

/** Whole turns of a phase are dropped: an angle is the same after a full day. */
const wrapped = (phase: number): number => {
  if (!Number.isFinite(phase)) return 0
  const whole = phase - Math.floor(phase)
  return whole < 0 ? whole + 1 : whole
}

/**
 * How far into its day a beat stands: 0 at dawn, 0.5 at midday, just under 1
 * before the next dawn. Backwards or unreadable beats never go negative.
 */
export const dayPhase = (localBeat: number): number => {
  if (!Number.isFinite(localBeat)) return 0
  const beat = Math.floor(localBeat)
  return (((beat % BEATS_PER_DAY) + BEATS_PER_DAY) % BEATS_PER_DAY) / BEATS_PER_DAY
}

/**
 * The room's light at a phase, in [0, 1]: a cosine peaking at midday and
 * bottoming out at midnight. Pure - the beat decides it, nothing else.
 */
export const daylight = (phase: number): number =>
  (1 + Math.cos(2 * Math.PI * (wrapped(phase) - LIGHT_PEAK))) / 2

/** The six named lights of a day, in the order they come. */
export type LightPhase = "dawn" | "morning" | "noon" | "afternoon" | "dusk" | "night"

// Band edges as fractions of the day, so they scale with BEATS_PER_DAY:
// dawn 06:00-08:00, morning to 12:00, noon to 14:00, afternoon to 18:00,
// dusk to 20:00, and night the rest. Tunable; the shape is what matters.
const DAWN_END = 1 / 12
const MORNING_END = 1 / 4
const NOON_END = 1 / 3
const AFTERNOON_END = 1 / 2
const DUSK_END = 7 / 12

/** Which light of the day a phase is in. */
export const lightPhaseOf = (phase: number): LightPhase => {
  const at = wrapped(phase)
  if (at < DAWN_END) return "dawn"
  if (at < MORNING_END) return "morning"
  if (at < NOON_END) return "noon"
  if (at < AFTERNOON_END) return "afternoon"
  if (at < DUSK_END) return "dusk"
  return "night"
}

/** A minute of the day, wrapped into [0, 1440). */
const wrapMinutes = (minute: number): number =>
  Number.isFinite(minute) ? ((minute % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY : 0

/** The in-world minute of the day at a phase: dawn is 06:00, midnight wraps to 0. */
export const minuteOfDay = (phase: number): number =>
  wrapMinutes(DAWN_MINUTE + wrapped(phase) * BEATS_PER_DAY * MINUTES_PER_BEAT)

/** An in-world minute rendered the way a clock face shows it, `HH:MM`. */
export const formatTimeOfDay = (minute: number): string => {
  const safe = Math.floor(wrapMinutes(minute))
  const hours = Math.floor(safe / 60)
  const minutes = safe % 60
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`
}

/** What the clock on the computer reads at a local beat. */
export const timeOfDayOf = (localBeat: number): string => formatTimeOfDay(minuteOfDay(dayPhase(localBeat)))

/** A stable choice among the phrasings of a band, changing beat by beat. */
const variant = (localBeat: number, count: number): number => {
  if (!Number.isFinite(localBeat) || count <= 0) return 0
  const beat = Math.abs(Math.floor(localBeat))
  return beat % count
}

const brightnessWord = (light: number): string => {
  if (light < 0.12) return "almost gone"
  if (light < 0.3) return "dim"
  if (light < 0.55) return "soft"
  if (light < 0.85) return "bright"
  return "glaring"
}

const colourWord = (band: LightPhase): string => {
  switch (band) {
    case "dawn":
      return "pink-grey"
    case "morning":
      return "pale gold"
    case "noon":
      return "white"
    case "afternoon":
      return "amber"
    case "dusk":
      return "red-grey"
    case "night":
      return "blue-black"
  }
}

const LIGHT_QUALITIES: Readonly<Record<LightPhase, readonly [string, ...string[]]>> = {
  dawn: ["The dark is thinning.", "Shapes are coming back out of the grey.", "The night is letting go."],
  morning: ["Shadows pool under things.", "Everything looks newly made.", "The room feels wide awake."],
  noon: ["Nothing casts a shadow.", "The light sits flat on everything.", "The room is at its brightest."],
  afternoon: ["The shadows have stretched long.", "The light has begun to lean.", "Gold gathers on one wall."],
  dusk: ["The corners have gone dim first.", "The room is folding itself away.", "What was bright is going grey."],
  night: ["Only what glows can be seen.", "The dark has closed in.", "The room keeps its light to itself."],
}

/**
 * The room's light in words, regenerated from the phase every beat. The
 * brightness and colour come from the continuous light; the quality line
 * rotates through a few phrasings so a long band never repeats itself.
 */
export const lightProse = (localBeat: number): string => {
  const phase = dayPhase(localBeat)
  const band = lightPhaseOf(phase)
  const qualities = LIGHT_QUALITIES[band]
  const quality = qualities[variant(localBeat, qualities.length)] ?? qualities[0]
  return `The light in the room is ${brightnessWord(daylight(phase))} and ${colourWord(band)}. ${quality}`
}

/** How long a stretch of beats feels, in words - never a count. */
export type ElapsedBand = "just now" | "a short while" | "a while" | "a long while" | "a very long while"

/**
 * The felt length of a stretch of beats, in day fractions: a moment, then a
 * few steps of vagueness until half a day, after which it only feels longer.
 */
export const elapsedBand = (beats: number): ElapsedBand => {
  const lived = Number.isFinite(beats) ? Math.max(0, beats) : 0
  if (lived <= 1) return "just now"
  if (lived < BEATS_PER_DAY / 8) return "a short while"
  if (lived < BEATS_PER_DAY / 4) return "a while"
  if (lived < BEATS_PER_DAY / 2) return "a long while"
  return "a very long while"
}

const ELAPSED_PHRASES: Readonly<Record<ElapsedBand, readonly [string, ...string[]]>> = {
  "just now": [
    "This moment follows the last almost without a seam.",
    "I have only just arrived in it.",
    "Nothing has had time to change.",
  ],
  "a short while": [
    "A short while has passed, I think.",
    "Not long has gone by - a short while at most.",
    "The last moment is close behind me.",
  ],
  "a while": [
    "A while has gone by, or so it seems to me.",
    "The moments have drawn out; a while has passed.",
    "I would call it a while since the day last felt solid.",
  ],
  "a long while": [
    "It feels like a long while since I had a clear sense of the day's shape.",
    "The day has stretched; a long while has passed.",
    "A long while, I think - longer than I would have guessed.",
  ],
  "a very long while": [
    "I could not say how long it has been; it feels like a very long while.",
    "The while has grown very long, and my sense of it thin.",
    "However long it has truly been, it feels like a very long while.",
  ],
}

/** The felt length of a stretch in words, with a fresh phrasing each beat. */
export const elapsedProse = (beats: number, localBeat: number): string => {
  const phrases = ELAPSED_PHRASES[elapsedBand(beats)]
  return phrases[variant(localBeat, phrases.length)] ?? phrases[0]
}

/**
 * Where a clock look is kept in the mind: the local beat of the last exact
 * reading, so elapsedness can correct to it after the look.
 */
export const TIME_BELIEF_STATE_KEY = "time.belief"

/** What the sense of time remembers: the last exact reading was at this beat. */
export interface TimeBelief {
  readonly anchorBeat: number
}

/** The belief a clock look leaves: the time is exact as of this beat. */
export const beliefFromClock = (localBeat: number): TimeBelief => ({
  anchorBeat: Number.isFinite(localBeat) ? Math.max(0, Math.floor(localBeat)) : 0,
})

/** Save a belief in the mind's key-value form. */
export const encodeTimeBelief = (belief: TimeBelief): string => JSON.stringify(belief)

/** Read a saved belief back; anything unreadable is simply no belief. */
export const parseTimeBelief = (raw: string | null): TimeBelief | null => {
  if (raw === null) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== "object" || parsed === null) return null
    const beat = (parsed as { anchorBeat?: unknown }).anchorBeat
    return typeof beat === "number" && Number.isFinite(beat) && beat >= 0
      ? { anchorBeat: Math.floor(beat) }
      : null
  } catch {
    return null
  }
}

/**
 * How many beats have passed since the last thing that anchored the sense of
 * time: a clock look, or - never older than the current day - dawn itself,
 * whose light is unmistakable. A belief from the future never counts back.
 */
export const beatsSinceLandmark = (localBeat: number, belief: TimeBelief | null): number => {
  if (!Number.isFinite(localBeat)) return 0
  const beat = Math.max(0, Math.floor(localBeat))
  const dawn = beat - (beat % BEATS_PER_DAY)
  const looked = belief === null ? dawn : Math.min(Math.max(dawn, belief.anchorBeat), beat)
  return beat - Math.max(dawn, looked)
}
