import { describe, expect, test } from "bun:test"
import {
  MAX_FRUSTRATION_PER_TICK,
  MAX_RELIEF_PER_TICK,
  drift,
  equilibriumOf,
  feelDrive,
  frustrate,
  frustrationOf,
  normalizeLevels,
  satisfactionOf,
  satisfy,
  type TickActions,
  valenceOf,
} from "../../../src/vigil/mind/limbic/drives"
import { DRIVE_NAMES, type DriveLevels } from "../../../src/vigil/mind/identity/card"
import type { BreathPace } from "../../../src/vigil/mind/rhythm/breathing"

const base: DriveLevels = { survival: 0.5, energy: 0.5, curiosity: 0.5, coherence: 0.5, social: 0.5 }
const levels = (overrides: Partial<DriveLevels> = {}): DriveLevels => ({ ...base, ...overrides })
const MINUTE = 60_000

describe("drives: needs rise with time", () => {
  test("time alone raises every drive toward 1", () => {
    const risen = drift(levels(), 10 * MINUTE)
    for (const name of DRIVE_NAMES) {
      expect(risen[name]).toBeGreaterThan(base[name])
      expect(risen[name]).toBeLessThanOrEqual(1)
    }
  })

  test("no time passing changes nothing", () => {
    expect(drift(levels(), 0)).toEqual(base)
  })

  test("time cannot run backwards: a negative elapsed is no drift", () => {
    expect(drift(levels(), -10 * MINUTE)).toEqual(base)
  })

  test("the longer I am away the higher the need", () => {
    const short = drift(levels(), 5 * MINUTE)
    const long = drift(levels(), 60 * MINUTE)
    for (const name of DRIVE_NAMES) expect(long[name]).toBeGreaterThan(short[name])
  })

  test("a starving need rises more than an almost-satisfied one", () => {
    const starving = drift(levels({ curiosity: 0.1 }), 10 * MINUTE).curiosity - 0.1
    const sated = drift(levels({ curiosity: 0.9 }), 10 * MINUTE).curiosity - 0.9
    expect(starving).toBeGreaterThan(sated)
  })

  test("needs never pass 1 and a full drive stays full", () => {
    const full = drift(levels({ survival: 1 }), 30 * 24 * 60 * MINUTE)
    expect(full.survival).toBe(1)
    for (const name of DRIVE_NAMES) expect(full[name]).toBeLessThanOrEqual(1)
  })
})

describe("drives: satisfaction lowers them", () => {
  test("satisfaction removes that share of what remains", () => {
    expect(satisfy(levels({ curiosity: 0.8 }), { curiosity: 0.25 }).curiosity).toBeCloseTo(0.6)
  })

  test("satisfying one drive leaves the others alone", () => {
    const after = satisfy(levels(), { social: 0.5 })
    expect(after.social).toBeCloseTo(0.25)
    for (const name of DRIVE_NAMES.filter((drive) => drive !== "social")) {
      expect(after[name]).toBe(base[name])
    }
  })

  test("relief is clamped: it never raises a drive and never pushes past 0", () => {
    expect(satisfy(levels(), { energy: 0 }).energy).toBe(base.energy)
    expect(satisfy(levels(), { energy: 2 }).energy).toBe(0)
  })
})

describe("drives: reading back and feeling", () => {
  test("a persisted record fills in every drive I know", () => {
    const read = normalizeLevels({ curiosity: 0.3 }, levels({ survival: 0.2 }))
    expect(read.curiosity).toBe(0.3)
    expect(read.survival).toBe(0.2)
    expect(Object.keys(read).sort()).toEqual([...DRIVE_NAMES].sort())
  })

  test("persisted levels are clamped and unknown names ignored", () => {
    const read = normalizeLevels({ curiosity: 1.5, energy: -1, mystery: 0.5 }, levels())
    expect(read.curiosity).toBe(1)
    expect(read.energy).toBe(0)
    expect("mystery" in read).toBe(false)
  })

  test("a drive reads as a feeling word by its intensity", () => {
    expect(feelDrive(0)).toBe("settled")
    expect(feelDrive(0.5)).toBe("stirring")
    expect(feelDrive(1)).toBe("burning")
  })
})

const actions = (overrides: Partial<TickActions> = {}): TickActions => ({
  perceived: 0,
  recalled: 0,
  journaled: false,
  noted: false,
  focused: false,
  refused: 0,
  failedOrders: 0,
  stagnated: false,
  ...overrides,
})

describe("drives: what living satisfies", () => {
  test("a finished turn eases survival and energy", () => {
    const relief = satisfactionOf(actions())
    expect(relief.survival).toBeGreaterThan(0)
    expect(relief.energy).toBeGreaterThan(0)
  })

  test("perceiving something eases curiosity and social", () => {
    const relief = satisfactionOf(actions({ perceived: 1 }))
    expect(relief.curiosity).toBeGreaterThan(0)
    expect(relief.social).toBeGreaterThan(0)
  })

  test("a memory that merely surfaced is no relief: only use will be", () => {
    expect(satisfactionOf(actions({ recalled: 5 }))).toEqual(satisfactionOf(actions()))
  })

  test("writing my journal and a note eases coherence", () => {
    const both = satisfactionOf(actions({ journaled: true, noted: true }))
    expect(both.coherence).toBeGreaterThan(0)
    expect(satisfactionOf(actions({ journaled: true })).coherence).toBeGreaterThan(
      satisfactionOf(actions({ noted: true })).coherence ?? 0,
    )
  })

  test("journaling is no contact: it leaves loneliness exactly where it was", () => {
    expect(satisfactionOf(actions({ journaled: true })).social).toBe(0)
  })

  test("only what came in from outside eases social", () => {
    expect(satisfactionOf(actions({ perceived: 1 })).social).toBeGreaterThan(0)
  })

  test("following a focus eases curiosity", () => {
    expect(satisfactionOf(actions({ focused: true })).curiosity).toBeGreaterThan(0)
  })

  test("one turn can only relieve so much", () => {
    const relief = satisfactionOf(actions({ perceived: 100, recalled: 100, focused: true }))
    expect(relief.curiosity).toBe(MAX_RELIEF_PER_TICK)
  })
})

describe("drives: what living frustrates", () => {
  test("a refused call rattles survival and curiosity", () => {
    const spike = frustrationOf(actions({ refused: 1 }))
    expect(spike.survival).toBeGreaterThan(0)
    expect(spike.curiosity).toBeGreaterThan(0)
  })

  test("a failed order stings more than a plain refusal", () => {
    expect(frustrationOf(actions({ failedOrders: 1 })).survival ?? 0).toBeGreaterThan(
      frustrationOf(actions({ refused: 1 })).survival ?? 0,
    )
  })

  test("circling a stale thread bores curiosity", () => {
    expect(frustrationOf(actions({ stagnated: true })).curiosity).toBeGreaterThan(0)
  })

  test("frustration has a ceiling per tick", () => {
    const spike = frustrationOf(actions({ refused: 100, failedOrders: 100, stagnated: true }))
    expect(spike.survival ?? 0).toBe(MAX_FRUSTRATION_PER_TICK)
    expect(spike.curiosity ?? 0).toBe(MAX_FRUSTRATION_PER_TICK)
  })
  test("frustration raises a need toward 1 instead of lowering it", () => {
    const before = levels({ survival: 0.5 })
    const after = frustrate(before, { survival: 0.2 })
    expect(after.survival).toBeGreaterThan(before.survival)
    expect(frustrate(levels({ survival: 1 }), { survival: 1 }).survival).toBe(1)
    expect(frustrate(before, { survival: -1 }).survival).toBe(before.survival)
  })
})

describe("drives: the quiet fixed point", () => {
  const paces: readonly BreathPace[] = ["eager", "steady", "quiet"]

  test("resting intensity stays inside the living band at every pace", () => {
    for (const pace of paces) {
      expect(equilibriumOf(pace)).toBeGreaterThanOrEqual(0.35)
      expect(equilibriumOf(pace)).toBeLessThanOrEqual(0.75)
    }
  })

  test("a quicker pace rests lower than a slow one", () => {
    expect(equilibriumOf("eager")).toBeLessThan(equilibriumOf("quiet"))
  })
})

describe("drives: valence, how it felt", () => {
  test("relieved needs feel good", () => {
    expect(valenceOf(levels(), levels({ curiosity: 0.3 }))).toBeGreaterThan(0)
  })

  test("rising needs feel bad", () => {
    expect(valenceOf(levels(), levels({ curiosity: 0.7 }))).toBeLessThan(0)
  })

  test("nothing changed feels neutral", () => {
    expect(valenceOf(levels(), levels())).toBe(0)
  })

  test("valence is an intensity in -1..1", () => {
    const screaming = levels({ survival: 1, energy: 1, curiosity: 1, coherence: 1, social: 1 })
    const sated = levels({ survival: 0, energy: 0, curiosity: 0, coherence: 0, social: 0 })
    expect(valenceOf(screaming, sated)).toBeLessThanOrEqual(1)
    expect(valenceOf(sated, screaming)).toBeGreaterThanOrEqual(-1)
  })
})

describe("drives: a broken clock never breaks the feeling", () => {
  test("an unreadable elapsed time is treated as no time at all", () => {
    expect(drift(levels(), Number.NaN)).toEqual(base)
    expect(drift(levels(), Number.POSITIVE_INFINITY)).toEqual(DRIVE_NAMES.reduce(
      (all, name) => ({ ...all, [name]: 1 }),
      {} as DriveLevels,
    ))
  })
})
