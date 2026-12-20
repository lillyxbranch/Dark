import { type Cause, Effect } from "effect"
import { decay, nightly, rehearse, weekly, type SleepPorts } from "./sleep"

/**
 * When each sleep job runs, in the process's local time.
 *
 * Nightly consolidation comes first; the week is reflected just after it on
 * Mondays; decay runs in the small hours; rehearsal comes around every six
 * hours so important fading memories resurface while the day is lived.
 */
export const SLEEP_SCHEDULES = {
  nightly: "0 3 * * *",
  weekly: "30 3 * * MON",
  decay: "0 4 * * *",
  rehearsal: "0 */6 * * *",
} as const

export type SleepJobName = keyof typeof SLEEP_SCHEDULES

/** One named piece of sleep work. */
export interface SleepJob {
  readonly name: SleepJobName
  readonly run: Effect.Effect<unknown, unknown>
}

/** A registered recurring job. */
export interface CronHandle {
  readonly stop: () => void
}

/** Where recurring jobs are placed: Bun.cron in life, a recorder in tests. */
export interface Cron {
  readonly schedule: (spec: string, run: () => Promise<void>) => CronHandle
}

/** The platform's in-process scheduler: no cron daemon, jobs die with the process. */
export const bunCron: Cron = {
  schedule: (spec, run) => {
    const job = Bun.cron(spec, run)
    return { stop: () => void job.stop() }
  },
}

/** The four jobs of a night, all running against the same mind and model. */
export const sleepJobs = (ports: SleepPorts): readonly SleepJob[] => [
  { name: "nightly", run: nightly(ports) },
  { name: "weekly", run: weekly(ports) },
  { name: "decay", run: decay(ports) },
  { name: "rehearsal", run: rehearse(ports) },
]

/**
 * Register every sleep job on the in-process cron.
 *
 * A job that fails is reported and the process lives on: sleep is maintenance,
 * never a reason to die. Bun.cron never overlaps a job with itself, and the
 * handles are returned so the daemon can stop them on shutdown.
 */
export const scheduleSleep = (
  jobs: readonly SleepJob[],
  cron: Cron,
  onError?: (name: SleepJobName, cause: Cause.Cause<unknown>) => void,
): readonly CronHandle[] =>
  jobs.map((job) =>
    cron.schedule(SLEEP_SCHEDULES[job.name], () =>
      Effect.runPromise(
        job.run.pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              onError?.(job.name, cause)
            }),
          ),
        ),
      ),
    ),
  )
