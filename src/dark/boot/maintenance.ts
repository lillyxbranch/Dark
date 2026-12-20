import { Cause, type Duration, Effect, Fiber, Queue, Semaphore, Stream } from "effect"
import type { SleepJob, SleepJobName } from "../../vigil/mind/sleep/schedule"

/** How many fired jobs may wait for the worker before the extra ones drop. */
export const MAINTENANCE_QUEUE_CAPACITY = 16

/** How long shutdown lets an interrupted job settle before it stops waiting. */
export const MAINTENANCE_GRACE = "5 seconds" satisfies Duration.Input

export interface MaintenanceOptions {
  /** Jobs that may wait at once; defaults to {@link MAINTENANCE_QUEUE_CAPACITY}. */
  readonly capacity?: number
  /** How long close awaits an interrupted job; defaults to {@link MAINTENANCE_GRACE}. */
  readonly grace?: Duration.Input
  /** A job that failed (not one interrupted by shutdown) is reported here. */
  readonly onError?: (name: SleepJobName, cause: Cause.Cause<unknown>) => void
  /** A job handed over while the bounded queue was full is dropped here. */
  readonly onDrop?: (name: SleepJobName) => void
}

/**
 * The room's single maintenance worker: cron-fired sleep jobs wait in one
 * bounded queue and run one at a time. Its semaphore is shared with continuous
 * consolidation, so the two kinds of sleep never overlap - consolidation skips
 * while a job runs, and a job waits while consolidation runs.
 */
export interface Maintenance {
  readonly semaphore: Semaphore.Semaphore
  /** Hand a job to the worker without blocking - safe from a cron callback. */
  readonly submit: (job: SleepJob) => boolean
  /**
   * Stop the worker: end the queue, interrupt the running job and await it for
   * at most the grace period. Idempotent, and safe to run in a finalizer.
   */
  readonly close: Effect.Effect<void>
}

/**
 * Start the one worker that runs the room's maintenance jobs.
 *
 * The worker is a detached fiber: nothing else awaits it, so `close` alone
 * decides how long shutdown waits. A failing job is reported and the worker
 * takes the next one; only interruption (shutdown) ends it.
 */
export const makeMaintenance = (options: MaintenanceOptions = {}): Effect.Effect<Maintenance> =>
  Effect.gen(function* () {
    const queue = yield* Queue.bounded<SleepJob, Cause.Done>(options.capacity ?? MAINTENANCE_QUEUE_CAPACITY)
    const semaphore = yield* Semaphore.make(1)

    const runOne = (job: SleepJob): Effect.Effect<void, unknown> =>
      job.run.pipe(
        Effect.asVoid,
        // A failure is the worker's business, not its death; an interrupt is
        // shutdown and must still end it.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.sync(() => options.onError?.(job.name, cause)),
        ),
      )

    const worker = Stream.fromQueue(queue).pipe(
      Stream.runForEach((job) => semaphore.withPermit(runOne(job))),
    )
    const fiber = yield* Effect.forkDetach(worker)

    const close = Queue.end(queue).pipe(
      Effect.asVoid,
      // Explicit order: no more jobs are accepted, then the worker is
      // interrupted and awaited - but never longer than the grace period.
      Effect.ensuring(
        Fiber.interrupt(fiber).pipe(
          Effect.timeoutOption(options.grace ?? MAINTENANCE_GRACE),
          Effect.asVoid,
        ),
      ),
    )

    return {
      semaphore,
      submit: (job) => {
        const accepted = Queue.offerUnsafe(queue, job)
        // A full queue drops the job; an ended one (shutdown) just refuses it.
        if (!accepted && Queue.isFullUnsafe(queue)) options.onDrop?.(job.name)
        return accepted
      },
      close,
    }
  })
