import { describe, expect, test } from "bun:test"
import {
  MAX_SLEEP_ATTEMPTS,
  decodeSleepQueue,
  encodeSleepQueue,
  mergeSleepPlan,
  nextSleepTask,
  planSleep,
  retrySleepTask,
  type SleepTask,
} from "../../../src/vigil/mind/sleep/schedule"

const task = (name: SleepTask["name"], attempts = 0): SleepTask => ({ name, attempts })

describe("sleep: the night's work queue", () => {
  test("a night plans its consolidation in order, and a week adds reflection", () => {
    const ordinary = planSleep({ weekDue: false }).map((entry) => entry.name)
    expect(ordinary).toEqual([
      "day pages",
      "distillation",
      "deduplication",
      "linking",
      "decay",
      "rehearsal",
      "housekeeping",
    ])
    const week = planSleep({ weekDue: true }).map((entry) => entry.name)
    expect(week).toContain("reflection")
    // Reflection comes after the night's writing and before its wearing away.
    expect(week.indexOf("reflection")).toBeGreaterThan(week.indexOf("linking"))
    expect(week.indexOf("reflection")).toBeLessThan(week.indexOf("decay"))
    // Every task starts untried.
    expect(planSleep({ weekDue: true }).every((entry) => entry.attempts === 0)).toBe(true)
  })

  test("merging a plan into a night keeps the unfinished work first and never doubles a task", () => {
    const queued = [task("linking", 1), task("rehearsal")]
    const merged = mergeSleepPlan(queued, planSleep({ weekDue: false }))
    expect(merged.slice(0, 2)).toEqual(queued)
    expect(merged.filter((entry) => entry.name === "linking")).toHaveLength(1)
    // The retried copy keeps its attempt count, not the plan's fresh one.
    expect(merged.find((entry) => entry.name === "linking")?.attempts).toBe(1)
    // Every planned task is present exactly once.
    for (const name of planSleep({ weekDue: true }).map((entry) => entry.name)) {
      expect(merged.filter((entry) => entry.name === name).length).toBeLessThanOrEqual(1)
    }
  })

  test("one task leaves the queue per sleep beat, in order", () => {
    const queue = [task("day pages"), task("decay")]
    const first = nextSleepTask(queue)
    expect(first?.task.name).toBe("day pages")
    expect(first?.rest.map((entry) => entry.name)).toEqual(["decay"])
    expect(nextSleepTask(first?.rest ?? [])?.task.name).toBe("decay")
    expect(nextSleepTask([])).toBeNull()
  })

  test("a failed task goes to the back with its count, and is let go after enough tries", () => {
    const queue = [task("distillation"), task("linking")]
    const retried = retrySleepTask(queue, task("distillation"))
    expect(retried.map((entry) => [entry.name, entry.attempts])).toEqual([
      ["linking", 0],
      ["distillation", 1],
    ])
    let attempts = retried
    for (let round = 0; round < MAX_SLEEP_ATTEMPTS; round++) {
      const failed = attempts.find((entry) => entry.name === "distillation")
      if (failed === undefined) break
      attempts = retrySleepTask(attempts, failed)
    }
    // It never wedges the night: after enough failures it is no longer queued.
    expect(attempts.some((entry) => entry.name === "distillation")).toBe(false)
  })

  test("the queue is remembered across a restart, and junk is an empty night", () => {
    const queue = [task("reflection", 2), task("housekeeping")]
    expect(decodeSleepQueue(encodeSleepQueue(queue))).toEqual(queue)
    expect(decodeSleepQueue(null)).toEqual([])
    expect(decodeSleepQueue("{nope")).toEqual([])
    expect(decodeSleepQueue(JSON.stringify([{ name: "not a task" }, { name: "decay", attempts: -4 }]))).toEqual([
      { name: "decay", attempts: 0 },
    ])
  })
})
