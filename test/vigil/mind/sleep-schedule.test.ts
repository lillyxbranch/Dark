import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { SLEEP_SCHEDULES, scheduleSleep, sleepJobs, type Cron } from "../../../src/vigil/mind/sleep/schedule"
import { fakeSleepModel } from "../../support/sleep"

interface Recorded {
  readonly spec: string
  readonly run: () => Promise<void>
  stopped: boolean
}

const recorder = (): { readonly cron: Cron; readonly jobs: Recorded[] } => {
  const jobs: Recorded[] = []
  return {
    jobs,
    cron: {
      schedule: (spec, run) => {
        const entry: Recorded = { spec, run, stopped: false }
        jobs.push(entry)
        return { stop: () => void (entry.stopped = true) }
      },
    },
  }
}

describe("sleep: schedule", () => {
  test("registers nightly, weekly, decay and rehearsal on the in-process cron", () => {
    const { cron, jobs } = recorder()

    const handles = scheduleSleep(sleepJobs({ memory: makeMemory(), model: fakeSleepModel() }), cron)

    expect(jobs.map((job) => job.spec)).toEqual([
      SLEEP_SCHEDULES.nightly,
      SLEEP_SCHEDULES.weekly,
      SLEEP_SCHEDULES.decay,
      SLEEP_SCHEDULES.rehearsal,
    ])
    handles.forEach((handle) => handle.stop())
    expect(jobs.every((job) => job.stopped)).toBe(true)
  })

  test("firing a job runs the real work; a failing job is reported, not thrown", async () => {
    const { cron, jobs } = recorder()
    const mind = makeMemory({ now: () => new Date("2026-12-19T23:00:00.000Z") })
    mind.writeEpisode({ summary: "the lamp", ts: "2026-12-19T08:00:00.000Z" })
    const failures: string[] = []

    scheduleSleep(sleepJobs({ memory: mind, model: fakeSleepModel() }), cron, (name) => failures.push(name))
    await jobs[0]?.run()
    expect(mind.dayPage("2026-12-19")?.page).toBe("A day: the lamp")
    expect(failures).toEqual([])

    const broken = recorder()
    scheduleSleep([{ name: "decay", run: Effect.fail("the mind broke") }], broken.cron, (name) =>
      failures.push(name),
    )
    // The handler resolves: a rejected promise would be an unhandled rejection.
    await expect(broken.jobs[0]?.run()).resolves.toBeUndefined()
    expect(failures).toEqual(["decay"])
  })
})
