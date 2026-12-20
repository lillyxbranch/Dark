import { describe, expect, test } from "bun:test"
import {
  applyPace,
  arrive,
  decodeBreath,
  defaultBreathConfig,
  encodeBreath,
  energyOf,
  energyNeedOf,
  firstBreath,
  hardStopReached,
  idle,
  intervalOf,
  restoreBreath,
  spend,
} from "../../../src/vigil/mind/rhythm/breathing"

const TODAY = "2026-12-19"
const YESTERDAY = "2026-12-18"

describe("breathing: the rhythm of the heartbeat", () => {
  test("the first breath is the base interval", () => {
    expect(firstBreath(TODAY).intervalMs).toBe(defaultBreathConfig.baseMs)
    expect(firstBreath(TODAY).intervalMs).toBe(10_000)
    expect(firstBreath(TODAY).idleBeats).toBe(0)
  })

  test("input snaps me to the floor and forgets the idling", () => {
    const idled = idle(idle(idle(firstBreath(TODAY))))
    const woken = arrive(idled)
    expect(woken.intervalMs).toBe(5_000)
    expect(woken.idleBeats).toBe(0)
  })

  test("an idle beat stretches the wait", () => {
    expect(idle(firstBreath(TODAY)).intervalMs).toBeGreaterThan(defaultBreathConfig.baseMs)
  })

  test("idling slows toward the ceiling and never past it", () => {
    let breath = firstBreath(TODAY)
    for (let beat = 0; beat < 100; beat++) breath = idle(breath)
    expect(breath.intervalMs).toBe(defaultBreathConfig.ceilingMs)
    expect(breath.idleBeats).toBe(100)
  })

  test("applyPace maps eager/steady/quiet within [floorMs, ceilingMs]", () => {
    const start = firstBreath(TODAY)
    expect(applyPace(start, "eager").intervalMs).toBe(8_000)
    expect(applyPace(start, "steady").intervalMs).toBe(20_000)
    expect(applyPace(start, "quiet").intervalMs).toBe(20_000)
  })

  test("pace targets come from the configuration, not literals", () => {
    const config = {
      ...defaultBreathConfig,
      ceilingMs: 60_000,
      paceMs: { eager: 6_000, steady: 30_000, quiet: 45_000 },
    }
    const start = firstBreath(TODAY, config)
    expect(applyPace(start, "eager", config).intervalMs).toBe(6_000)
    expect(applyPace(start, "steady", config).intervalMs).toBe(30_000)
    expect(applyPace(start, "quiet", config).intervalMs).toBe(45_000)
  })

  test("a configured pace is clamped to the rhythm's range", () => {
    const config = {
      ...defaultBreathConfig,
      floorMs: 6_000,
      ceilingMs: 40_000,
      paceMs: { eager: 1_000, steady: 20_000, quiet: 90_000 },
    }
    const start = firstBreath(TODAY, config)
    expect(applyPace(start, "eager", config).intervalMs).toBe(6_000)
    expect(applyPace(start, "steady", config).intervalMs).toBe(20_000)
    expect(applyPace(start, "quiet", config).intervalMs).toBe(40_000)
  })

  test("an unreadable configured pace falls back to its default", () => {
    const config = {
      ...defaultBreathConfig,
      paceMs: { eager: Number.NaN, steady: 0, quiet: -1 },
    }
    const start = firstBreath(TODAY, config)
    expect(applyPace(start, "eager", config).intervalMs).toBe(8_000)
    expect(applyPace(start, "steady", config).intervalMs).toBe(20_000)
    expect(applyPace(start, "quiet", config).intervalMs).toBe(20_000)
  })

  test("the idle beat after a pace holds it, then growth resumes", () => {
    const paced = applyPace(firstBreath(TODAY), "eager")
    expect(idle(paced).intervalMs).toBe(8_000)
    expect(idle(idle(paced)).intervalMs).toBe(12_000)
  })

  test("input after a long idle snaps back to the floor", () => {
    let breath = firstBreath(TODAY)
    for (let beat = 0; beat < 20; beat++) breath = idle(breath)
    expect(arrive(breath).intervalMs).toBe(5_000)
  })

  test("an unreadable breath still idles sanely", () => {
    const broken = { intervalMs: Number.NaN, idleBeats: Number.NaN, day: TODAY, spent: 0 }
    const idled = idle(broken)
    expect(idled.intervalMs).toBe(defaultBreathConfig.baseMs * defaultBreathConfig.growth)
    expect(idled.idleBeats).toBe(1)
  })
})

describe("breathing: the energy budget", () => {
  test("a fresh day has full energy", () => {
    expect(energyOf(firstBreath(TODAY))).toBe(1)
  })

  test("consumed budget lowers the energy drive", () => {
    const spent = spend(firstBreath(TODAY), 250_000)
    expect(energyOf(spent)).toBeLessThan(energyOf(firstBreath(TODAY)))
  })

  test("the energy drive is the share of the budget left, never below zero", () => {
    const half = spend(firstBreath(TODAY), defaultBreathConfig.dailyBudget / 2)
    expect(energyOf(half)).toBeCloseTo(0.5)
    expect(energyOf(spend(firstBreath(TODAY), 10 * defaultBreathConfig.dailyBudget))).toBe(0)
  })

  test("spending piles up over the day", () => {
    const twice = spend(spend(firstBreath(TODAY), 1_000), 500)
    expect(twice.spent).toBe(1_500)
  })

  test("an unreadable or negative spend costs nothing", () => {
    expect(spend(firstBreath(TODAY), Number.NaN).spent).toBe(0)
    expect(spend(firstBreath(TODAY), -5_000).spent).toBe(0)
  })

  test("a new day starts the budget over", () => {
    const exhausted = spend(firstBreath(YESTERDAY), defaultBreathConfig.dailyBudget)
    expect(energyOf(exhausted)).toBe(0)

    const today = spend(exhausted, 1_000, TODAY)
    expect(today.day).toBe(TODAY)
    expect(today.spent).toBe(1_000)
    expect(energyOf(today)).toBeGreaterThan(0.99)
  })

  test("a consumed budget reads as a louder energy need", () => {
    const need = (spent: number): number => energyNeedOf(spend(firstBreath(TODAY), spent))
    expect(need(0)).toBe(0)
    expect(need(defaultBreathConfig.dailyBudget / 2)).toBeCloseTo(0.5)
    expect(need(defaultBreathConfig.dailyBudget)).toBe(1)
  })

  test("rhythm changes keep the day's spending", () => {
    const spent = spend(firstBreath(TODAY), 5_000)
    expect(idle(spent).spent).toBe(5_000)
    expect(arrive(spent).spent).toBe(5_000)
  })
})

describe("breathing: self-throttling", () => {
  const halfBudget = (): ReturnType<typeof firstBreath> =>
    spend(firstBreath(TODAY), defaultBreathConfig.dailyBudget / 2)

  test("a full budget leaves the wait alone", () => {
    expect(intervalOf(firstBreath(TODAY))).toBe(defaultBreathConfig.baseMs)
  })

  test("a low budget stretches the interval", () => {
    expect(intervalOf(halfBudget())).toBeGreaterThan(intervalOf(firstBreath(TODAY)))
  })

  test("the less energy, the longer the wait", () => {
    const quarter = spend(firstBreath(TODAY), defaultBreathConfig.dailyBudget * 0.75)
    const almostEmpty = spend(firstBreath(TODAY), defaultBreathConfig.dailyBudget * 0.9)
    expect(intervalOf(quarter)).toBeLessThan(intervalOf(almostEmpty))
  })

  test("half the budget, half the pace", () => {
    expect(intervalOf(halfBudget())).toBe(defaultBreathConfig.baseMs * 2)
  })

  test("an exhausted budget stretches the most, and no further", () => {
    const exhausted = spend(firstBreath(TODAY), defaultBreathConfig.dailyBudget)
    expect(intervalOf(exhausted)).toBe(defaultBreathConfig.baseMs * defaultBreathConfig.maxThrottle)
  })

  test("throttling stacks on idling: a tired wait is longer than a rested one", () => {
    const rested = idle(idle(firstBreath(TODAY)))
    const tired = idle(idle(halfBudget()))
    expect(intervalOf(tired)).toBe(intervalOf(rested) * 2)
  })

  test("throttling never goes below the floor", () => {
    const quick = arrive(firstBreath(TODAY))
    expect(intervalOf(quick)).toBeGreaterThanOrEqual(defaultBreathConfig.floorMs)
    expect(intervalOf(spend(quick, defaultBreathConfig.dailyBudget))).toBeGreaterThanOrEqual(
      defaultBreathConfig.floorMs,
    )
  })

  test("no hard daily stop is configured by default: an exhausted day still breathes", () => {
    // The default shape has a soft budget, not a stop.
    expect(defaultBreathConfig.hardStop).toBe(false)
    const farPast = spend(firstBreath(TODAY), 100 * defaultBreathConfig.dailyBudget)
    expect(energyOf(farPast)).toBe(0)
    expect(hardStopReached(farPast)).toBe(false)
    // Fully throttled is the slowest it gets - a finite wait, never a stop.
    expect(Number.isFinite(intervalOf(farPast))).toBe(true)
    expect(intervalOf(farPast)).toBe(defaultBreathConfig.baseMs * defaultBreathConfig.maxThrottle)
  })

  test("the opt-in hard stop is reached only once the day's budget is gone", () => {
    const config = { ...defaultBreathConfig, hardStop: true }
    expect(hardStopReached(firstBreath(TODAY), config)).toBe(false)
    expect(hardStopReached(spend(firstBreath(TODAY), config.dailyBudget / 2), config)).toBe(false)
    expect(hardStopReached(spend(firstBreath(TODAY), config.dailyBudget), config)).toBe(true)
    expect(hardStopReached(spend(firstBreath(TODAY), 2 * config.dailyBudget), config)).toBe(true)
  })

  test("the hard stop follows the day: yesterday's exhaustion does not stop today", () => {
    const config = { ...defaultBreathConfig, hardStop: true }
    const exhausted = spend(firstBreath(YESTERDAY), config.dailyBudget)
    expect(hardStopReached(exhausted, config)).toBe(true)
    expect(hardStopReached(spend(exhausted, 1, TODAY), config)).toBe(false)
  })
})

describe("breathing: waking again after a restart", () => {
  test("a breath saved today comes back as it was", () => {
    const lived = spend(idle(idle(firstBreath(TODAY))), 10_000)

    const restored = restoreBreath(decodeBreath(encodeBreath(lived)), TODAY)

    expect(restored.intervalMs).toBe(lived.intervalMs)
    expect(restored.idleBeats).toBe(lived.idleBeats)
    expect(restored.spent).toBe(10_000)
  })

  test("a breath from another day forgets what was spent", () => {
    const yesterday = spend(firstBreath(YESTERDAY), defaultBreathConfig.dailyBudget)

    const restored = restoreBreath(yesterday, TODAY)

    expect(restored.day).toBe(TODAY)
    expect(restored.spent).toBe(0)
    expect(energyOf(restored)).toBe(1)
  })

  test("nothing saved is simply a first breath", () => {
    expect(restoreBreath(null, TODAY)).toEqual(firstBreath(TODAY))
    expect(restoreBreath(undefined, TODAY)).toEqual(firstBreath(TODAY))
  })

  test("a corrupt breath is a first breath, not a crash", () => {
    expect(restoreBreath("not a breath", TODAY)).toEqual(firstBreath(TODAY))
    expect(restoreBreath({ intervalMs: Number.NaN, spent: "lots" }, TODAY)).toEqual(firstBreath(TODAY))
    expect(decodeBreath("{ not json")).toBeNull()
    expect(decodeBreath(null)).toBeNull()
  })

  test("an absurd saved interval is brought back into the sane range", () => {
    const tooLong = restoreBreath({ ...firstBreath(TODAY), intervalMs: 10 * 60 * 60_000 }, TODAY)
    const tooShort = restoreBreath({ ...firstBreath(TODAY), intervalMs: -1 }, TODAY)
    expect(tooLong.intervalMs).toBe(defaultBreathConfig.ceilingMs)
    expect(tooShort.intervalMs).toBe(defaultBreathConfig.floorMs)
  })

  test("a negative spend restores as nothing spent", () => {
    expect(restoreBreath({ ...firstBreath(TODAY), spent: -20_000 }, TODAY).spent).toBe(0)
  })

  test("whatever was saved, the wait after a restart is sane", () => {
    const garbage = { intervalMs: 1e12, spent: -1, idleBeats: -3, day: TODAY }
    const restored = restoreBreath(garbage, TODAY)
    expect(intervalOf(restored)).toBeGreaterThanOrEqual(defaultBreathConfig.floorMs)
    expect(intervalOf(restored)).toBeLessThanOrEqual(
      defaultBreathConfig.ceilingMs * defaultBreathConfig.maxThrottle,
    )
  })
})
