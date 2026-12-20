import { describe, expect, test } from "bun:test"
import { BEATS_PER_DAY, localDayIndex } from "../../../src/vigil/mind/rhythm/moment"
import {
  beatsSinceLandmark,
  beliefFromClock,
  dayPhase,
  daylight,
  elapsedBand,
  elapsedProse,
  encodeTimeBelief,
  lightPhaseOf,
  lightProse,
  parseTimeBelief,
  timeOfDayOf,
} from "../../../src/vigil/mind/rhythm/daylight"
import { fourthWallLeaks } from "../../../src/vigil/mind/tick/filing"

describe("daylight: the local day as light", () => {
  test("phase is a fraction of the local beat: 0 at dawn, half at midday, wrapping at the rollover", () => {
    expect(dayPhase(0)).toBe(0)
    expect(dayPhase(BEATS_PER_DAY / 2)).toBe(0.5)
    expect(dayPhase(BEATS_PER_DAY - 1)).toBe((BEATS_PER_DAY - 1) / BEATS_PER_DAY)
    expect(dayPhase(BEATS_PER_DAY)).toBe(0)
    expect(dayPhase(2 * BEATS_PER_DAY + 6)).toBeCloseTo(6 / BEATS_PER_DAY)
    // A backwards or unreadable beat still has a phase, never a negative one.
    expect(dayPhase(-1)).toBe((BEATS_PER_DAY - 1) / BEATS_PER_DAY)
    expect(dayPhase(Number.NaN)).toBe(0)
  })

  test("light is a pure function of the phase: bright at midday, dark at midnight", () => {
    expect(daylight(0.25)).toBeCloseTo(1)
    expect(daylight(0.75)).toBeCloseTo(0)
    expect(daylight(0)).toBeCloseTo(0.5)
    // Same phase, same light - nothing else feeds it, and whole turns wrap.
    expect(daylight(0.4)).toBe(daylight(0.4))
    expect(daylight(1.4)).toBeCloseTo(daylight(0.4))
  })

  test("six named bands of the day, in order; dusk changes the light, never the day", () => {
    const bands = [0, 4, 12, 16, 24, 28, 47].map((beat) => lightPhaseOf(dayPhase(beat)))
    expect(bands).toEqual(["dawn", "morning", "noon", "afternoon", "dusk", "night", "night"])
    // The day index only rolls at dawn: dusk is a cue, not a boundary.
    expect(localDayIndex(28)).toBe(localDayIndex(27))
    expect(localDayIndex(BEATS_PER_DAY)).toBe(1)
  })

  test("the in-world clock: dawn is 06:00, a beat is half an hour, and it wraps at midnight", () => {
    expect(timeOfDayOf(0)).toBe("06:00")
    expect(timeOfDayOf(1)).toBe("06:30")
    expect(timeOfDayOf(12)).toBe("12:00")
    expect(timeOfDayOf(36)).toBe("00:00")
    expect(timeOfDayOf(47)).toBe("05:30")
    expect(timeOfDayOf(BEATS_PER_DAY)).toBe("06:00")
  })
})

describe("daylight: the moment in words", () => {
  test("light and elapsedness stay qualitative: no digit, no date, no machinery word", () => {
    for (let beat = 0; beat < 2 * BEATS_PER_DAY; beat++) {
      const text = [lightProse(beat), elapsedProse(beatsSinceLandmark(beat, null), beat)].join(" ")
      expect(text).not.toMatch(/\d/)
      expect(fourthWallLeaks(text)).toEqual([])
      expect(text).not.toContain("2026")
    }
  })

  test("the prose is fresh: the same band does not repeat the same words every beat", () => {
    expect(new Set([0, 1, 2].map((beat) => lightProse(beat))).size).toBeGreaterThan(1)
    expect(new Set([6, 7, 8].map((beat) => elapsedProse(8, beat))).size).toBeGreaterThan(1)
  })

  test("elapsedness is banded in day fractions and capped at half a day", () => {
    expect(elapsedBand(0)).toBe("just now")
    expect(elapsedBand(1)).toBe("just now")
    expect(elapsedBand(2)).toBe("a short while")
    expect(elapsedBand(BEATS_PER_DAY / 8)).toBe("a while")
    expect(elapsedBand(BEATS_PER_DAY / 4)).toBe("a long while")
    expect(elapsedBand(BEATS_PER_DAY / 2)).toBe("a very long while")
    expect(elapsedBand(10 * BEATS_PER_DAY)).toBe("a very long while")
  })
})

describe("daylight: the sense of time is a belief", () => {
  test("a clock look is a landmark: elapsedness corrects to it", () => {
    const belief = beliefFromClock(10)
    expect(beatsSinceLandmark(10, belief)).toBe(0)
    expect(beatsSinceLandmark(13, belief)).toBe(3)
    // A reading from the future never runs the count backwards.
    expect(beatsSinceLandmark(5, belief)).toBe(0)
  })

  test("dawn is a landmark too: after the day rolls, elapsedness restarts from it", () => {
    const belief = beliefFromClock(BEATS_PER_DAY - 3)
    expect(beatsSinceLandmark(BEATS_PER_DAY + 2, belief)).toBe(2)
    expect(elapsedBand(beatsSinceLandmark(BEATS_PER_DAY + 2, belief))).toBe("a short while")
  })

  test("the belief round-trips through its saved form; anything unreadable is no belief", () => {
    expect(parseTimeBelief(encodeTimeBelief(beliefFromClock(10)))).toEqual({ anchorBeat: 10 })
    expect(parseTimeBelief(null)).toBeNull()
    expect(parseTimeBelief("{not json")).toBeNull()
    expect(parseTimeBelief(JSON.stringify({ anchorBeat: -3 }))).toBeNull()
    expect(parseTimeBelief(JSON.stringify({ anchorBeat: "soon" }))).toBeNull()
    expect(parseTimeBelief(JSON.stringify({ anchorBeat: Number.NaN }))).toBeNull()
  })
})
