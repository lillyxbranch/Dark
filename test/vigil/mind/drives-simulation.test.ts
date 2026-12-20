import { describe, expect, test } from "bun:test"
import { DRIVE_NAMES, initialDrives, type DriveLevels } from "../../../src/vigil/mind/identity/card"
import {
  ORDINARY_INPUTS_PER_MINUTE,
  drift,
  equilibriumOf,
  frustrate,
  frustrationOf,
  satisfactionOf,
  satisfy,
  type TickActions,
} from "../../../src/vigil/mind/limbic/drives"
import { withBudget } from "../../../src/vigil/mind/tick/tick"
import { applyPace, firstBreath, type BreathPace } from "../../../src/vigil/mind/rhythm/breathing"

/**
 * A headless life: no model, no room, no clock - just the drive arithmetic a
 * beat performs, repeated long enough to see where a life settles. It stands
 * in for the hundred thousand little things a real tick does, so that the
 * constants in `drives.ts` are validated against a life instead of a mood.
 */

const TICKS = 10_000
/** The first beats start from birth levels; the band is about the life after them. */
const WARMUP = 500
const SEEDS = [1, 7, 42, 12_345, 99_999] as const
const PACES: readonly BreathPace[] = ["eager", "steady", "quiet"]

/** A drive this low has gone numb, this high is screaming: neither is living. */
const BAND = { low: 0.2, high: 0.9 } as const
/** Below this a drive is effectively flat, whatever its mean. */
const VARIANCE_FLOOR = 1e-5
/** A drive this high is pinned; it may not stay there for a whole stretch. */
const PINNED_AT = 0.95
const PINNED_LIMIT = 50

/** One day's budget, and the point where the day's work is done and it starts over. */
const DAILY_BUDGET = 1_000_000
const BUDGET_SPENT_BEFORE_REST = 0.85 * DAILY_BUDGET
const COST_PER_BEAT = { base: 15_000, spread: 10_000 } as const

/** A tiny deterministic PRNG, so a failed run is reproducible from its seed. */
const mulberry32 = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** An uneven murmur: a Poisson draw with the expected count, by Knuth's method. */
const ordinaryInputs = (random: () => number, minutes: number): number => {
  const expected = ORDINARY_INPUTS_PER_MINUTE * minutes
  const limit = Math.exp(-expected)
  let count = 0
  let product = random()
  while (product > limit) {
    count++
    product *= random()
  }
  return count
}

/**
 * One life at one pace: every beat drifts with the wait, lives its turn, and
 * pays the day's budget. Inputs arrive with time, the turn always files its
 * episode, and now and then it focuses, lingers, is refused or gets stuck.
 */
const simulate = (pace: BreathPace, seed: number): readonly DriveLevels[] => {
  const random = mulberry32(seed)
  const breath = applyPace(firstBreath("1970-01-01"), pace)
  const minutes = breath.intervalMs / 60_000
  let levels = initialDrives
  let spent = 0
  const lived: DriveLevels[] = []

  for (let beat = 0; beat < TICKS; beat++) {
    levels = drift(levels, breath.intervalMs)
    const actions: TickActions = {
      perceived: ordinaryInputs(random, minutes),
      recalled: random() < 0.3 ? Math.floor(random() * 3) : 0,
      journaled: true,
      noted: random() < 0.3,
      focused: random() < 0.5,
      refused: random() < 0.1 ? 1 : 0,
      failedOrders: random() < 0.03 ? 1 : 0,
      stagnated: random() < 0.08,
    }
    levels = frustrate(satisfy(levels, satisfactionOf(actions)), frustrationOf(actions))
    // The day's budget: work spends it, and rest gives it back when the day turns.
    spent += COST_PER_BEAT.base + random() * COST_PER_BEAT.spread
    if (spent > BUDGET_SPENT_BEFORE_REST) spent = 0
    levels = withBudget(levels, spent / DAILY_BUDGET)
    if (beat >= WARMUP) lived.push(levels)
  }

  return lived
}

const summary = (samples: readonly number[]): { min: number; max: number; mean: number; variance: number } => {
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length
  const variance = samples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / samples.length
  return { min: Math.min(...samples), max: Math.max(...samples), mean, variance }
}

/** The longest stretch a drive spent pinned at or above `PINNED_AT`. */
const longestPinned = (samples: readonly number[]): number => {
  let streak = 0
  let longest = 0
  for (const value of samples) {
    streak = value >= PINNED_AT ? streak + 1 : 0
    longest = Math.max(longest, streak)
  }
  return longest
}

describe("drives: ten thousand beats of a life", () => {
  for (const pace of PACES) {
    test(`at a ${pace} pace every drive stays alive: inside the band, moving, never pinned`, () => {
      const breaches: string[] = []
      for (const seed of SEEDS) {
        const lived = simulate(pace, seed)
        for (const name of DRIVE_NAMES) {
          const samples = lived.map((levels) => levels[name])
          const stats = summary(samples)
          const where = `${name} (seed ${seed})`
          if (stats.min < BAND.low || stats.max > BAND.high) {
            breaches.push(`${where}: ranged ${stats.min.toFixed(3)}..${stats.max.toFixed(3)}`)
          }
          if (stats.variance <= VARIANCE_FLOOR) {
            breaches.push(`${where}: flat (variance ${stats.variance.toExponential(2)})`)
          }
          const pinned = longestPinned(samples)
          if (pinned >= PINNED_LIMIT) breaches.push(`${where}: pinned ${pinned} beats`)
        }
      }
      expect({ pace, breaches }).toEqual({ pace, breaches: [] })
    })
  }

  test("the quiet fixed point predicts where a lived life actually rests", () => {
    for (const pace of PACES) {
      const lived = simulate(pace, SEEDS[0])
      const resting = summary(lived.flatMap((levels) => DRIVE_NAMES.map((name) => levels[name]))).mean
      expect(Math.abs(resting - equilibriumOf(pace))).toBeLessThan(0.12)
    }
  })
})
