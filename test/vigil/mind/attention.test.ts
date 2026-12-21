import { describe, expect, test } from "bun:test"
import { attend, driveRelevance, nextFocus, noveltyOf, rankGoals, STAGNATION_BEATS, urgencyOf } from "../../../src/vigil/mind/limbic/attention"
import type { Thread } from "../../../src/vigil/mind/memory/store/memory"
import { DRIVE_NAMES, type DriveLevels } from "../../../src/vigil/mind/identity/card"
import { NOW } from "../../support/fixtures"

const MINUTE = 60_000

const minutesAgo = (minutes: number): string => new Date(NOW.getTime() - minutes * MINUTE).toISOString()

let nextId = 0
const thread = (title: string, overrides: Partial<Thread> = {}): Thread => ({
  id: `thread:${++nextId}`,
  type: "thread",
  title,
  status: "open",
  summary: "",
  createdAt: NOW.toISOString(),
  lastTouched: NOW.toISOString(),
  ...overrides,
})

const drives = (overrides: Partial<DriveLevels> = {}): DriveLevels => {
  const base = Object.fromEntries(DRIVE_NAMES.map((name) => [name, 0.5])) as Record<string, number>
  return { ...base, ...overrides } as DriveLevels
}

describe("attention: how alive a goal is", () => {
  test("a goal that speaks to a burning need is more relevant than one that speaks to a settled need", () => {
    const text = "learn what the lamp does"

    expect(driveRelevance(text, drives({ curiosity: 0.9 }))).toBeGreaterThan(
      driveRelevance(text, drives({ curiosity: 0.1 })),
    )
  })

  test("a goal whose words speak to no need is as relevant as an average need", () => {
    const even = drives()

    expect(driveRelevance("zzz qqq", even)).toBeCloseTo(0.5)
  })

  test("relevance stays a share between 0 and 1", () => {
    const everything = driveRelevance(
      "survive safe learn remember talk help rest think",
      drives({ survival: 1, energy: 1, curiosity: 1, coherence: 1, social: 1 }),
    )

    expect(everything).toBeGreaterThanOrEqual(0)
    expect(everything).toBeLessThanOrEqual(1)
  })

  test("a goal that has waited longer is more urgent", () => {
    const waited = thread("watch the door", { lastTouched: minutesAgo(30) })
    const fresh = thread("watch the door", { lastTouched: minutesAgo(1) })

    expect(urgencyOf(waited, NOW)).toBeGreaterThan(urgencyOf(fresh, NOW))
  })

  test("even a brand new goal is urgent: it is unmet from the moment it exists", () => {
    expect(urgencyOf(thread("watch the door"), NOW)).toBeGreaterThan(0)
  })

  test("a new goal is more novel than an old one, and novelty never dies", () => {
    const young = thread("watch the door")
    const old = thread("watch the door", { createdAt: minutesAgo(120) })

    expect(noveltyOf(young, NOW)).toBeGreaterThan(noveltyOf(old, NOW))
    expect(noveltyOf(old, NOW)).toBeGreaterThan(0)
  })

  test("goals rank best first, by drive relevance times urgency times novelty", () => {
    const burning = thread("learn the lamp", { lastTouched: minutesAgo(20) })
    const cold = thread("watch the door", { lastTouched: minutesAgo(20) })

    const ranked = rankGoals([cold, burning], drives({ curiosity: 0.9 }), NOW)

    expect(ranked[0]?.thread.id).toBe(burning.id)
    const scores = ranked.map((goal) => goal.score)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
    expect(ranked[0]?.score).toBeCloseTo(
      (ranked[0]?.relevance ?? 0) * (ranked[0]?.urgency ?? 0) * (ranked[0]?.novelty ?? 0),
    )
  })

  test("equally alive goals keep the order I already carry them in", () => {
    const first = thread("one")
    const second = thread("two")

    expect(rankGoals([first, second], drives(), NOW).map((goal) => goal.thread.id)).toEqual([first.id, second.id])
  })
})

describe("attention: what I attend to", () => {
  test("with nothing carried, the most alive goal becomes my focus", () => {
    const burning = thread("learn the lamp")
    const cold = thread("watch the door")

    const attention = attend({ goals: [cold, burning], drives: drives({ curiosity: 0.9 }), at: NOW })

    expect(attention.focus?.id).toBe(burning.id)
    expect(attention.carried).toBeNull()
    expect(attention.interruption).toBeNull()
  })

  test("a carried goal stays my focus even when another goal is more alive", () => {
    const carried = thread("watch the door")
    const alluring = thread("learn everything")

    const attention = attend({
      goals: [carried, alluring],
      drives: drives({ curiosity: 1 }),
      at: NOW,
      carried,
    })

    expect(attention.focus?.id).toBe(carried.id)
  })

  test("a focus held for ten beats lets a livelier goal take attention, leaving the old goal open", () => {
    const carried = thread("watch the door")
    const alluring = thread("learn everything")

    const attention = attend({
      goals: [carried, alluring],
      drives: drives({ curiosity: 1 }),
      at: NOW,
      carried,
      focusStreak: 10,
    })

    expect(attention.focus?.id).toBe(alluring.id)
    // Attention moved; the goal itself did not close and is still carried.
    expect(attention.carried?.id).toBe(carried.id)
    expect(attention.ranked.map((goal) => goal.thread.id)).toContain(carried.id)
  })

  test("before the threshold even a livelier goal does not displace the carried one", () => {
    const carried = thread("watch the door")
    const alluring = thread("learn everything")

    const attention = attend({
      goals: [carried, alluring],
      drives: drives({ curiosity: 1 }),
      at: NOW,
      carried,
      focusStreak: STAGNATION_BEATS,
    })

    expect(attention.focus?.id).toBe(carried.id)
  })

  test("a tired mind loses its grip on a carried goal sooner", () => {
    const carried = thread("watch the door")
    const alluring = thread("learn everything")
    const focusAt = (wakeEffort: number) =>
      attend({
        goals: [carried, alluring],
        drives: drives({ curiosity: 1 }),
        at: NOW,
        carried,
        focusStreak: STAGNATION_BEATS,
        wakeEffort,
      }).focus?.id

    expect(focusAt(0)).toBe(carried.id)
    // At the same streak, a body straining to stay awake lets the livelier
    // goal take attention - fatigue thins the hold, it does not close the goal.
    expect(focusAt(1)).toBe(alluring.id)
  })

  test("a carried goal that is no longer open is forgotten", () => {
    const closed = thread("done", { status: "done" })
    const open = thread("next")

    const attention = attend({ goals: [open], drives: drives(), at: NOW, carried: closed })

    expect(attention.carried).toBeNull()
    expect(attention.focus?.id).toBe(open.id)
  })

  test("a salient input pulls my focus to the goal it speaks to", () => {
    const carried = thread("count the lamps")
    const other = thread("answer the other Vigil")

    const attention = attend({
      goals: [carried, other],
      drives: drives({ social: 0.9 }),
      at: NOW,
      carried,
      inbox: ["another Vigil is calling for help"],
    })

    expect(attention.interruption?.goal?.id).toBe(other.id)
    expect(attention.focus?.id).toBe(other.id)
    // My carried goal is untouched: the interruption lasts this tick.
    expect(attention.carried?.id).toBe(carried.id)
  })

  test("a boring input does not interrupt", () => {
    const carried = thread("count the lamps")
    const other = thread("answer the other Vigil")

    const attention = attend({
      goals: [carried, other],
      drives: drives({ social: 0.1 }),
      at: NOW,
      carried,
      inbox: ["another Vigil is calling for help"],
    })

    expect(attention.interruption).toBeNull()
    expect(attention.focus?.id).toBe(carried.id)
  })

  test("a salient input about nothing I carry takes my attention for the tick, leaving my goal untouched", () => {
    const carried = thread("count the lamps")

    const attention = attend({
      goals: [carried],
      drives: drives({ curiosity: 0.9 }),
      at: NOW,
      carried,
      inbox: ["I wonder about the dark"],
    })

    expect(attention.interruption?.goal).toBeNull()
    expect(attention.focus).toBeNull()
    expect(attention.carried?.id).toBe(carried.id)
  })
})

describe("attention: what I carry into the next tick", () => {
  test("the focus chosen by filing is what I carry next", () => {
    const chosen = thread("the lamp")

    expect(nextFocus({ attended: null, chosenFocus: chosen, goals: [chosen], drives: drives(), at: NOW })?.id).toBe(
      chosen.id,
    )
  })

  test("a goal I still hold stays carried", () => {
    const carried = thread("watch the door")
    const alluring = thread("learn everything")

    expect(
      nextFocus({ attended: carried, goals: [carried, alluring], drives: drives({ curiosity: 1 }), at: NOW })?.id,
    ).toBe(carried.id)
  })

  test("a goal that is no longer open hands the focus to the best remaining goal", () => {
    const gone = thread("done", { status: "done" })
    const first = thread("learn the lamp")
    const second = thread("watch the door")

    expect(
      nextFocus({
        attended: gone,
        goals: [second, first],
        drives: drives({ curiosity: 0.9 }),
        at: NOW,
      })?.id,
    ).toBe(first.id)
  })

  test("with no goals left there is no focus", () => {
    expect(nextFocus({ attended: null, goals: [], drives: drives(), at: NOW })).toBeNull()
  })
})
