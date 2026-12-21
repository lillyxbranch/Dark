import { Cause, type Duration, Deferred, Effect, Fiber, Queue, Semaphore, Stream } from "effect"
import type { SleepJob, SleepTaskName } from "../../vigil/mind/sleep/schedule"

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
  readonly onError?: (name: SleepTaskName, cause: Cause.Cause<unknown>) => void
  /** A job handed over while the bounded queue was full is dropped here. */
  readonly onDrop?: (name: SleepTaskName) => void
}

/**
 * The room's single maintenance worker: sleep jobs wait in one bounded queue
 * and run one at a time. Its semaphore is shared with continuous consolidation,
 * so the two kinds of sleep never overlap - consolidation skips while a job
 * runs, and a job waits while consolidation runs.
 */
export interface Maintenance {
  readonly semaphore: Semaphore.Semaphore
  /** Hand a job to the worker without blocking. */
  readonly submit: (job: SleepJob) => boolean
  /**
   * Hand a job to the worker and wait until it settles: the sleeping beat that
   * planned it learns whether it finished, and can put it back if it failed.
   * Shutdown interrupts the wait exactly as it interrupts the job.
   */
  readonly run: (job: SleepJob) => Effect.Effect<unknown, unknown>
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
      run: (job) =>
        Effect.gen(function* () {
          const settled = yield* Deferred.make<unknown, unknown>()
          // The worker reports the job's own exit back to the beat that
          // handed it over - success, failure or shutdown's interruption.
          yield* Queue.offer(queue, {
            name: job.name,
            run: job.run.pipe(Effect.onExit((exit) => Deferred.done(settled, exit))),
          })
          return yield* Deferred.await(settled)
        }),
      close,
    }
  })
