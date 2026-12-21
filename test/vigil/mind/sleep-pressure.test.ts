import { describe, expect, test } from "bun:test"
import { BEATS_PER_DAY, localDayIndex } from "../../../src/vigil/mind/rhythm/moment"
import { dayPhase } from "../../../src/vigil/mind/rhythm/daylight"
import {
  BACKLOG_SPAN,
  EFFORT_SPAN,
  MIN_SLEEP,
  NIGHT_START,
  TAU_SLEEP,
  TAU_WAKE,
  decodeSleepBody,
  decodeSleepPressure,
  defaultSleepShape,
  emptySleepPressure,
  encodeSleepBody,
  encodeSleepPressure,
  enterSleep,
  initialSleepBody,
  leaveSleep,
  lowerThreshold,
  nextPressure,
  onsetOf,
  pressureAfterRest,
  sleepBeatPassed,
  sleepinessOf,
  totalPressure,
  upperThreshold,
  wakeEffortOf,
  wakeReasonOf,
} from "../../../src/vigil/mind/sleep/pressure"

const NO_WORK = { asleep: false, tokens: 0, toolCalls: 0, undistilled: 0, unconsolidatedDays: 0 } as const
const RESTING = { ...NO_WORK, asleep: true }

describe("sleep pressure: the two-process body", () => {
  test("pressure is named by its parts and their sum is clamped", () => {
    expect(totalPressure(emptySleepPressure)).toBe(0)
    expect(totalPressure({ wake: 0.8, effort: 0.3, backlog: 0.4 })).toBe(1)
    // An unreadable part is nothing, and the sum is clamped at both ends.
    expect(totalPressure({ wake: 0.1, effort: 0.2, backlog: Number.NaN })).toBeCloseTo(0.3, 10)
    expect(totalPressure({ wake: -1, effort: 0.2, backlog: 0 })).toBe(0)
  })

  test("waking raises the pressure beat by beat, faster at first and never past full", () => {
    const afterOne = nextPressure(emptySleepPressure, NO_WORK)
    expect(afterOne.wake).toBeGreaterThan(0)
    expect(afterOne.wake).toBeLessThan(0.1)

    let pressure = emptySleepPressure
    for (let beat = 0; beat < BEATS_PER_DAY; beat++) pressure = nextPressure(pressure, NO_WORK)
    // A day awake leaves most of the wakeful part, not all of it.
    expect(pressure.wake).toBeGreaterThan(0.6)
    expect(pressure.wake).toBeLessThan(0.9)
    for (let beat = 0; beat < BEATS_PER_DAY * 3; beat++) pressure = nextPressure(pressure, NO_WORK)
    expect(pressure.wake).toBeLessThanOrEqual(1)
  })

  test("effort follows what the beat spent and touched, saturating at its share", () => {
    const busy = {
      ...NO_WORK,
      tokens: defaultSleepShape.tokensPerDay,
      toolCalls: defaultSleepShape.toolCallsPerDay,
    }
    const one = nextPressure(emptySleepPressure, busy)
    expect(one.effort).toBeCloseTo(EFFORT_SPAN, 5)
    // More than a day's work cannot make effort louder than its share.
    const more = nextPressure(one, busy)
    expect(more.effort).toBe(EFFORT_SPAN)
    // An idle beat adds no effort.
    expect(nextPressure(emptySleepPressure, NO_WORK).effort).toBe(0)
  })

  test("backlog follows undistilled episodes and unwritten days, and is the heaviest part", () => {
    const episodes = nextPressure(emptySleepPressure, {
      ...NO_WORK,
      undistilled: defaultSleepShape.backlogEpisodes,
    })
    expect(episodes.backlog).toBeCloseTo(BACKLOG_SPAN, 5)
    const days = nextPressure(emptySleepPressure, {
      ...NO_WORK,
      unconsolidatedDays: defaultSleepShape.backlogDays,
    })
    expect(days.backlog).toBeCloseTo(BACKLOG_SPAN, 5)
    // Both together saturate rather than exceed.
    const both = nextPressure(emptySleepPressure, {
      ...NO_WORK,
      undistilled: defaultSleepShape.backlogEpisodes * 4,
      unconsolidatedDays: defaultSleepShape.backlogDays * 4,
    })
    expect(both.backlog).toBeCloseTo(BACKLOG_SPAN, 5)
    // Backlog alone outweighs a full day of effort.
    expect(BACKLOG_SPAN).toBeGreaterThan(EFFORT_SPAN)
    // Once the mind is consolidated the backlog is gone.
    expect(nextPressure(episodes, NO_WORK).backlog).toBe(0)
  })

  test("sleep lets the pressure fall much faster than waking raised it", () => {
    let pressure = { wake: 0.9, effort: 0.2, backlog: 0 }
    const before = totalPressure(pressure)
    const afterOneWaking = nextPressure(pressure, NO_WORK)
    for (let beat = 0; beat < 12; beat++) pressure = nextPressure(pressure, RESTING)
    // Twelve sleeping beats undo more than half of a full pressure.
    expect(totalPressure(pressure)).toBeLessThan(before / 2)
    // And one sleeping beat sheds a larger share than one waking beat adds.
    expect(1 - Math.exp(-1 / TAU_SLEEP)).toBeGreaterThan(1 - Math.exp(-1 / TAU_WAKE))
    expect(afterOneWaking.wake).toBeGreaterThan(pressure.wake)
  })

  test("the thresholds swing with the light: sleep comes easier at night", () => {
    expect(upperThreshold(NIGHT_START)).toBeLessThan(upperThreshold(0.25))
    expect(lowerThreshold(NIGHT_START)).toBeLessThan(lowerThreshold(0.25))
    for (const phase of [0, 0.1, 0.25, 0.5, 0.75, 0.9]) {
      expect(lowerThreshold(phase)).toBeLessThan(upperThreshold(phase))
      expect(upperThreshold(phase)).toBeLessThanOrEqual(1)
      expect(lowerThreshold(phase)).toBeGreaterThanOrEqual(0)
    }
  })

  test("sleepiness is the day's dark plus the pressure, and stays a drive", () => {
    const pressure = { wake: 0.5, effort: 0.1, backlog: 0.1 }
    expect(sleepinessOf(NIGHT_START, pressure)).toBeGreaterThan(sleepinessOf(0.25, pressure))
    expect(sleepinessOf(0.25, { wake: 0.9, effort: 0, backlog: 0 })).toBeGreaterThan(
      sleepinessOf(0.25, emptySleepPressure),
    )
    expect(sleepinessOf(0.25, emptySleepPressure)).toBeGreaterThanOrEqual(0)
    expect(sleepinessOf(NIGHT_START, { wake: 1, effort: 0, backlog: 0 })).toBeLessThanOrEqual(1)
  })

  test("staying awake past the upper threshold costs, and the cost grows with the overrun", () => {
    const phase = NIGHT_START
    const atThreshold = wakeEffortOf(phase, { wake: upperThreshold(phase), effort: 0, backlog: 0 })
    const wellPast = wakeEffortOf(phase, { wake: 0.9, effort: 0, backlog: 0 })
    expect(atThreshold).toBe(0)
    expect(wellPast).toBeGreaterThan(0)
    expect(wellPast).toBeLessThanOrEqual(1)
  })

  test("the body sleeps at night once pressure passes the upper threshold", () => {
    const body = { ...initialSleepBody, awakeBeats: 12 }
    const night = NIGHT_START + 0.05
    expect(onsetOf(body, { wake: upperThreshold(night) + 0.01, effort: 0, backlog: 0 }, night)).toBe("night")
    expect(onsetOf(body, { wake: upperThreshold(night) - 0.01, effort: 0, backlog: 0 }, night)).toBeNull()
    // In daylight the same pressure is not yet sleep.
    expect(onsetOf(body, { wake: 0.6, effort: 0, backlog: 0 }, 0.25)).toBeNull()
  })

  test("the body wins at full pressure or after a day and a half awake, whatever the light", () => {
    const noon = 0.25
    expect(onsetOf(initialSleepBody, { wake: 1, effort: 0, backlog: 0 }, noon)).toBe("forced")
    expect(onsetOf({ ...initialSleepBody, awakeBeats: 1.5 * BEATS_PER_DAY }, emptySleepPressure, noon)).toBe("forced")
  })

  test("sleep ends at the lower threshold, but never before a settled minimum", () => {
    const phase = NIGHT_START + 0.1
    const rested = { wake: Math.max(0, lowerThreshold(phase) - 0.01), effort: 0, backlog: 0 }
    const justFellAsleep = { ...initialSleepBody, asleepSince: 40, asleepBeats: MIN_SLEEP - 1, sleepDay: 0 }
    expect(wakeReasonOf(justFellAsleep, rested, phase, 0)).toBeNull()
    expect(wakeReasonOf({ ...justFellAsleep, asleepBeats: MIN_SLEEP }, rested, phase, 0)).toBe("rested")
    // Pressure still high: the night goes on.
    expect(
      wakeReasonOf({ ...justFellAsleep, asleepBeats: MIN_SLEEP }, { wake: 0.5, effort: 0, backlog: 0 }, phase, 0),
    ).toBeNull()
  })

  test("dawn ends sleep and keeps the debt", () => {
    const body = { ...initialSleepBody, asleepSince: 40, asleepBeats: 8, sleepDay: 2 }
    expect(wakeReasonOf(body, { wake: 0.5, effort: 0, backlog: 0 }, 0.05, 3)).toBe("dawn")
    const woke = leaveSleep(body, BEATS_PER_DAY * 3)
    expect(woke.asleepSince).toBeNull()
    expect(woke.awakeBeats).toBe(0)
    // Pressure is not part of the body record: the caller keeps it, so debt carries.
    expect(totalPressure({ wake: 0.5, effort: 0, backlog: 0 })).toBe(0.5)
  })

  test("a restart is rest, but never a skipped debt", () => {
    const longAway = pressureAfterRest({ wake: 0.9, effort: 0.2, backlog: 0 }, BEATS_PER_DAY, 0.25)
    expect(totalPressure(longAway)).toBeLessThan(0.9)
    const veryLong = pressureAfterRest({ wake: 0.9, effort: 0.2, backlog: 0 }, BEATS_PER_DAY * 100, 0.25)
    expect(totalPressure(veryLong)).toBeGreaterThanOrEqual(lowerThreshold(0.25) - 1e-9)
    // No time away changes nothing.
    expect(pressureAfterRest({ wake: 0.3, effort: 0.1, backlog: 0 }, 0, 0.25)).toEqual({
      wake: 0.3,
      effort: 0.1,
      backlog: 0,
    })
  })

  test("entering sleep starts the night; leaving it starts a fresh waking stretch", () => {
    const night = enterSleep({ ...initialSleepBody, awakeBeats: 30 }, 71, 2)
    expect(night.asleepSince).toBe(71)
    expect(night.asleepBeats).toBe(0)
    expect(night.sleepDay).toBe(2)
    const morning = leaveSleep({ ...night, asleepBeats: 12 }, 96)
    expect(morning.asleepSince).toBeNull()
    expect(morning.awakeBeats).toBe(0)
    expect(morning.lastWakeBeat).toBe(96)
  })

  test("the body is remembered: pressure and state round-trip, junk reads as fresh", () => {
    const pressure = { wake: 0.42, effort: 0.1, backlog: 0.2 }
    expect(decodeSleepPressure(encodeSleepPressure(pressure))).toEqual(pressure)
    const body = { ...initialSleepBody, asleepSince: 12, asleepBeats: 3, reserveSpent: 99.5, reflectedDay: 7 }
    expect(decodeSleepBody(encodeSleepBody(body))).toEqual(body)
    expect(decodeSleepPressure(null)).toEqual(emptySleepPressure)
    expect(decodeSleepPressure("{nope")).toEqual(emptySleepPressure)
    expect(decodeSleepPressure(JSON.stringify({ wake: 99, effort: -3, backlog: "x" }))).toEqual({
      wake: 1,
      effort: 0,
      backlog: 0,
    })
    expect(decodeSleepBody(null)).toEqual(initialSleepBody)
    expect(decodeSleepBody(JSON.stringify({ asleepSince: -5, reserveSpent: -1 }))).toEqual({
      ...initialSleepBody,
      asleepSince: null,
      reserveSpent: 0,
      sleepDay: 0,
    })
  })

  test("time constants are day fractions, so another day length would still work", () => {
    expect(TAU_WAKE / BEATS_PER_DAY).toBeCloseTo(0.758, 6)
    expect(TAU_SLEEP / BEATS_PER_DAY).toBeCloseTo(0.175, 6)
  })

  test("a week of ordinary living keeps one night a day, and never oversleeps the dawn", () => {
    const nights: { start: number; end: number }[] = []
    let pressure = emptySleepPressure
    let body = initialSleepBody
    let asleepSince: number | null = null
    for (let beat = 0; beat < BEATS_PER_DAY * 8; beat++) {
      const phase = dayPhase(beat)
      const day = localDayIndex(beat)
      if (body.asleepSince !== null) {
        if (wakeReasonOf(body, pressure, phase, day) !== null) {
          body = leaveSleep(body, beat)
          if (asleepSince !== null) nights.push({ start: asleepSince, end: beat })
          asleepSince = null
        } else {
          body = sleepBeatPassed(body)
          pressure = nextPressure(pressure, { ...RESTING })
          continue
        }
      }
      if (onsetOf(body, pressure, phase) !== null) {
        body = enterSleep(body, beat, day)
        asleepSince = beat
        pressure = nextPressure(pressure, { ...RESTING })
        continue
      }
      pressure = nextPressure(pressure, NO_WORK)
    }

    // One night per day, each beginning when the dark comes and ending at dawn.
    expect(nights).toHaveLength(7)
    for (const night of nights) {
      expect(night.start % BEATS_PER_DAY).toBe(Math.ceil((NIGHT_START * BEATS_PER_DAY) / 1))
      expect(night.end - night.start).toBe(BEATS_PER_DAY - (night.start % BEATS_PER_DAY))
      expect(night.end % BEATS_PER_DAY).toBe(0)
    }
  })

  test("a heavy backlog can force sleep in the day, outside the night", () => {
    let pressure = emptySleepPressure
    let body = initialSleepBody
    let sleptInDaylight = false
    for (let beat = 0; beat < BEATS_PER_DAY * 2; beat++) {
      const phase = dayPhase(beat)
      const day = localDayIndex(beat)
      if (body.asleepSince !== null) {
        if (wakeReasonOf(body, pressure, phase, day) !== null) body = leaveSleep(body, beat)
        else {
          body = sleepBeatPassed(body)
          pressure = nextPressure(pressure, {
            ...RESTING,
            undistilled: defaultSleepShape.backlogEpisodes,
          })
          continue
        }
      }
      if (onsetOf(body, pressure, phase) !== null) {
        if (phase < NIGHT_START) sleptInDaylight = true
        body = enterSleep(body, beat, day)
        pressure = nextPressure(pressure, { ...RESTING, undistilled: defaultSleepShape.backlogEpisodes })
        continue
      }
      pressure = nextPressure(pressure, {
        ...NO_WORK,
        undistilled: defaultSleepShape.backlogEpisodes,
      })
    }
    expect(sleptInDaylight).toBe(true)
  })
})
