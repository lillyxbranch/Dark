import { describe, expect, test } from "bun:test"
import { makeMemory } from "../../../src/vigil/mind/memory/store/memory"
import { SLEEP_SCHEDULES, scheduleSleep, sleepJobs, type Cron, type SleepJob } from "../../../src/vigil/mind/sleep/schedule"
import { fakeSleepModel } from "../../support/sleep"

interface Recorded {
  readonly spec: string
  readonly run: () => void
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

    const handles = scheduleSleep(sleepJobs({ memory: makeMemory(), model: fakeSleepModel() }), cron, () => {})
    expect(jobs.map((job) => job.spec)).toEqual([
      SLEEP_SCHEDULES.nightly,
      SLEEP_SCHEDULES.weekly,
      SLEEP_SCHEDULES.decay,
      SLEEP_SCHEDULES.rehearsal,
    ])
    handles.forEach((handle) => handle.stop())
    expect(jobs.every((job) => job.stopped)).toBe(true)
  })

  test("firing a job only enqueues it - the cron never runs the work itself", () => {
    const { cron, jobs } = recorder()
    const sleep = sleepJobs({ memory: makeMemory(), model: fakeSleepModel() })
    const queued: SleepJob[] = []

    scheduleSleep(sleep, cron, (job) => queued.push(job))

    for (const scheduled of jobs) {
      // A synchronous callback: no promise, so no Effect.runPromise inside cron.
      expect(scheduled.run()).toBeUndefined()
    }
    expect(queued).toEqual([...sleep])
  })
})
