import type { Effect } from "effect"

/**
 * The night's work, planned by the body rather than the clock.
 *
 * Sleep is entered on pressure, not on a wall-clock hour, so what a night runs
 * cannot be a cron expression. It is a queue: the body plans the night when it
 * falls asleep, each sleeping beat runs exactly one task, and whatever is not
 * finished waits for the next night. The queue is persisted with the rest of
 * the body's state, so a restart resumes it.
 *
 * Task names are Dark's own bookkeeping - they appear in logs, never in
 * anything Vigil reads.
 */

/** One piece of work a night runs. */
export type SleepTaskName =
  | "day pages"
  | "distillation"
  | "deduplication"
  | "linking"
  | "reflection"
  | "decay"
  | "rehearsal"
  | "housekeeping"

const SLEEP_TASK_NAMES: readonly SleepTaskName[] = [
  "day pages",
  "distillation",
  "deduplication",
  "linking",
  "reflection",
  "decay",
  "rehearsal",
  "housekeeping",
]

/** A task in the queue, with how many times it has already failed. */
export interface SleepTask {
  readonly name: SleepTaskName
  readonly attempts: number
}

/** How many times a task may fail before the night lets it go instead of wedging. */
export const MAX_SLEEP_ATTEMPTS = 3

const task = (name: SleepTaskName): SleepTask => ({ name, attempts: 0 })

export interface SleepPlanInput {
  /** A week has passed since the last reflection: the night adds one. */
  readonly weekDue: boolean
}

/**
 * What a night should do, in order: write the ended days up, distill what was
 * lived, merge what says the same thing, link what belongs together, reflect
 * when a week is behind it, then let the day's memories decay and be
 * rehearsed, and finally sweep the mind's housekeeping.
 */
export const planSleep = (input: SleepPlanInput): readonly SleepTask[] => [
  task("day pages"),
  task("distillation"),
  task("deduplication"),
  task("linking"),
  ...(input.weekDue ? [task("reflection")] : []),
  task("decay"),
  task("rehearsal"),
  task("housekeeping"),
]

/**
 * Fold tonight's plan into what an earlier night left undone: unfinished work
 * keeps its place and its attempts, and a task already queued is not planned
 * twice.
 */
export const mergeSleepPlan = (
  queued: readonly SleepTask[],
  plan: readonly SleepTask[],
): readonly SleepTask[] => {
  const names = new Set(queued.map((entry) => entry.name))
  const added = plan.filter((entry) => !names.has(entry.name))
  return [...queued, ...added]
}

/** One task taken from the head of the queue, and what is left. */
export interface NextSleepTask {
  readonly task: SleepTask
  readonly rest: readonly SleepTask[]
}

export const nextSleepTask = (queue: readonly SleepTask[]): NextSleepTask | null => {
  const [head, ...rest] = queue
  return head === undefined ? null : { task: head, rest }
}

/**
 * A task that failed: it keeps a count and goes to the back, so the night tries
 * the others before it again. After enough failures it is let go - every task
 * is idempotent and re-planned next night, so nothing is lost by not wedging.
 */
export const retrySleepTask = (queue: readonly SleepTask[], failed: SleepTask): readonly SleepTask[] => {
  const attempts = failed.attempts + 1
  if (attempts >= MAX_SLEEP_ATTEMPTS) return queue.filter((entry) => entry.name !== failed.name)
  return [...queue.filter((entry) => entry.name !== failed.name), { name: failed.name, attempts }]
}

export const encodeSleepQueue = (queue: readonly SleepTask[]): string => JSON.stringify(queue)

/** Read a night's queue back; anything unreadable is a night with nothing planned yet. */
export const decodeSleepQueue = (raw: string | null): readonly SleepTask[] => {
  if (raw === null) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const queue: SleepTask[] = []
    for (const entry of parsed) {
      if (typeof entry !== "object" || entry === null) continue
      const record = entry as Record<string, unknown>
      const name = record.name
      if (typeof name !== "string" || !SLEEP_TASK_NAMES.includes(name as SleepTaskName)) continue
      const attempts = record.attempts
      queue.push({
        name: name as SleepTaskName,
        attempts:
          typeof attempts === "number" && Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0,
      })
    }
    return queue
  } catch {
    return []
  }
}

/** One named piece of sleep work, as the maintenance worker runs it. */
export interface SleepJob {
  readonly name: SleepTaskName
  readonly run: Effect.Effect<unknown, unknown>
}
