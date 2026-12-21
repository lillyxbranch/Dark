import { Cause, Effect, Ref } from "effect"
import type { EventLog } from "../logging/event-log"
import type { Memory } from "../../vigil/mind/memory/store/memory"
import type { Maintenance } from "./maintenance"
import {
  EFFORT_SPAN,
  BACKLOG_SPAN,
  SLEEP_RESERVE_SHARE,
  awakeBeatLived,
  decodeSleepBody,
  decodeSleepPressure,
  defaultSleepShape,
  encodeSleepBody,
  encodeSleepPressure,
  enterSleep,
  isAsleep,
  leaveSleep,
  nextPressure,
  onsetOf,
  pressureAfterRest,
  sleepBeatPassed,
  sleepinessOf,
  totalPressure,
  wakeEffortOf,
  wakeReasonOf,
  type SleepBody,
  type SleepPressure,
} from "../../vigil/mind/sleep/pressure"
import {
  decodeSleepQueue,
  encodeSleepQueue,
  mergeSleepPlan,
  nextSleepTask,
  planSleep,
  retrySleepTask,
  type SleepTask,
  type SleepTaskName,
} from "../../vigil/mind/sleep/schedule"
import { dayPhase } from "../../vigil/mind/rhythm/daylight"
import { localDayIndex } from "../../vigil/mind/rhythm/moment"
import { asRecord } from "../../shared/read"

/**
 * The room's sleep, decided by the body rather than the clock.
 *
 * Each beat the sleeper is asked to begin: it wakes at dawn or at the lower
 * threshold, falls asleep at night when pressure passes the upper threshold
 * (or is forced by the hard floor), and otherwise reports how sleepy the
 * waking turn should feel. While asleep it runs exactly one task from the
 * night's persisted queue, charges the consolidation reserve, holds the
 * waking breath untouched, and lets pressure fall. Nothing here reads a wall
 * clock: the local beat and the persisted body are the whole state.
 */

/** Where the homeostatic pressure lives in the mind's state. */
export const SLEEP_PRESSURE_KEY = "sleep.pressure"
/** Where the sleeping body lives in the mind's state. */
export const SLEEP_BODY_KEY = "sleep.body"
/** Where the night's unfinished work lives in the mind's state. */
export const SLEEP_QUEUE_KEY = "sleep.queue"

/** How many local days make a week: the reflection cadence. */
export const WEEK = 7

/** What a sleeping beat reports to the beat that called it. */
export interface SleepBeat {
  /** The beat was slept, not lived awake: the waking turn must not run. */
  readonly asleep: boolean
  /** How sleepy the body is, 0..1, for the drive record and the prose. */
  readonly sleepiness: number
  /** How far staying awake overruns the light, 0..1: resistance has a cost. */
  readonly wakeEffort: number
}

export interface SleeperDeps {
  readonly memory: Pick<
    Memory,
    "readState" | "writeState" | "undistilledEpisodes" | "unconsolidatedDays"
  >
  readonly log: Pick<EventLog, "emit">
  /** The one maintenance worker: a sleeping beat hands it one task and waits. */
  readonly maintenance: Pick<Maintenance, "run">
  /** The work each night task runs, by name. */
  readonly jobs: Readonly<Record<SleepTaskName, Effect.Effect<unknown, unknown>>>
  /** Tokens kept for consolidation each day; waking spend never touches it. */
  readonly reserve: number
  /** What one consolidation task is charged against the reserve. */
  readonly costPerTask: number
  /** The local beat this room woke on: where a restart's rest is measured. */
  readonly localBeat: number
  /** World beats missed while the room was down: rest, never a skipped debt. */
  readonly missedBeats?: number
  /** The day's token budget, so effort is weighed against a real day. */
  readonly tokensPerDay?: number
}

export interface Sleeper {
  /** Whether the room is asleep right now. */
  readonly asleep: Effect.Effect<boolean>
  /**
   * Begin one beat. While awake, this reports how sleepy the waking turn should
   * feel and decides whether this beat is the one that falls asleep. While
   * asleep, it wakes if it is time, or runs one task from the night's queue.
   */
  readonly begin: (localBeat: number) => Effect.Effect<SleepBeat>
  /** The waking turn was lived: count what it spent and touched into pressure. */
  readonly lived: (work: {
    readonly tokens: number
    readonly toolCalls: number
  }) => Effect.Effect<void>
}

/** The task name as a log event fragment: spaces are not event names. */
const slug = (name: SleepTaskName): string => name.replaceAll(" ", ".")

/**
 * Start the room's sleeper, reading the body it left behind. Time away is rest:
 * pressure relaxes as if slept, but never below the lower threshold, so an
 * outage cannot skip a debt.
 */
export const makeSleeper = (deps: SleeperDeps): Effect.Effect<Sleeper> =>
  Effect.gen(function* () {
    const shape = {
      ...defaultSleepShape,
      ...(deps.tokensPerDay === undefined ? {} : { tokensPerDay: deps.tokensPerDay }),
    }

    const rememberedPressure = decodeSleepPressure(deps.memory.readState(SLEEP_PRESSURE_KEY))
    const bootPressure = pressureAfterRest(
      rememberedPressure,
      deps.missedBeats ?? 0,
      dayPhase(deps.localBeat),
    )
    const rememberedBody = decodeSleepBody(deps.memory.readState(SLEEP_BODY_KEY))
    const rememberedQueue = decodeSleepQueue(deps.memory.readState(SLEEP_QUEUE_KEY))

    const pressure = yield* Ref.make<SleepPressure>(bootPressure)
    const body = yield* Ref.make<SleepBody>(rememberedBody)
    const queue = yield* Ref.make<readonly SleepTask[]>(rememberedQueue)
    const resting = yield* Ref.make(isAsleep(rememberedBody))

    if (bootPressure !== rememberedPressure) {
      deps.memory.writeState(SLEEP_PRESSURE_KEY, encodeSleepPressure(bootPressure))
    }

    const savePressure = (next: SleepPressure): Effect.Effect<void> =>
      Effect.sync(() => deps.memory.writeState(SLEEP_PRESSURE_KEY, encodeSleepPressure(next))).pipe(
        Effect.andThen(Ref.set(pressure, next)),
      )

    const saveBody = (next: SleepBody): Effect.Effect<void> =>
      Effect.sync(() => deps.memory.writeState(SLEEP_BODY_KEY, encodeSleepBody(next))).pipe(
        Effect.andThen(Ref.set(body, next)),
      )

    const saveQueue = (next: readonly SleepTask[]): Effect.Effect<void> =>
      Effect.sync(() => deps.memory.writeState(SLEEP_QUEUE_KEY, encodeSleepQueue(next))).pipe(
        Effect.andThen(Ref.set(queue, next)),
      )

    const saveResting = (next: boolean): Effect.Effect<void> => Ref.set(resting, next)

    /** What the mind is carrying that has not been slept over yet. */
    const backlog = Effect.sync(() => ({
      undistilled: deps.memory.undistilledEpisodes(defaultSleepShape.backlogEpisodes).length,
      unconsolidatedDays: deps.memory.unconsolidatedDays().length,
    }))

    /** One task of the night, then the pressure of a slept beat. */
    const sleepOneTask = (dayIndex: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const current = yield* Ref.get(body)
        const pending = nextSleepTask(yield* Ref.get(queue))

        if (pending !== null && current.reserveSpent + deps.costPerTask <= deps.reserve) {
          const task = pending.task
          yield* saveQueue(pending.rest)
          yield* deps.maintenance.run({ name: task.name, run: deps.jobs[task.name] }).pipe(
            Effect.tap((value) =>
              Effect.gen(function* () {
                const worked = yield* Ref.get(body)
                yield* saveBody({
                  ...worked,
                  reserveSpent: worked.reserveSpent + deps.costPerTask,
                  reflectedDay: task.name === "reflection" ? dayIndex : worked.reflectedDay,
                })
                deps.log.emit({
                  type: `vigil.sleep.${slug(task.name)}`,
                  source: "vigil",
                  data: { task: task.name, ...(asRecord(value) ?? {}) },
                })
              }),
            ),
            Effect.catchCause((cause) =>
              // Shutdown is not a task failure: it must end this beat too.
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.gen(function* () {
                    yield* saveQueue(retrySleepTask(yield* Ref.get(queue), task))
                    deps.log.emit({
                      type: "vigil.sleep.task.failed",
                      source: "vigil",
                      data: { task: task.name, cause: Cause.pretty(cause) },
                    })
                  }),
            ),
          )
        } else if (pending !== null) {
          deps.log.emit({
            type: "vigil.sleep.reserve",
            source: "vigil",
            data: { task: pending.task.name, spent: current.reserveSpent, reserve: deps.reserve },
          })
        }

        yield* saveBody(sleepBeatPassed(yield* Ref.get(body)))
        const counts = yield* backlog
        yield* savePressure(
          nextPressure(yield* Ref.get(pressure), { asleep: true, tokens: 0, toolCalls: 0, ...counts }, shape),
        )
      })

    const begin = (localBeat: number): Effect.Effect<SleepBeat> =>
      Effect.gen(function* () {
        const dayIndex = localDayIndex(localBeat)
        const phase = dayPhase(localBeat)
        let current = yield* Ref.get(body)

        // Dawn belongs to a new day: the consolidation reserve starts over.
        if (current.reserveDay !== dayIndex) {
          current = { ...current, reserveDay: dayIndex, reserveSpent: 0 }
          yield* saveBody(current)
        }

        if (isAsleep(current)) {
          const reason = wakeReasonOf(current, yield* Ref.get(pressure), phase, dayIndex)
          if (reason === null) {
            yield* sleepOneTask(dayIndex)
            return {
              asleep: true,
              sleepiness: sleepinessOf(phase, yield* Ref.get(pressure)),
              wakeEffort: 0,
            }
          }
          yield* saveBody(leaveSleep(current, localBeat))
          yield* saveResting(false)
          deps.log.emit({ type: "vigil.sleep.woke", source: "vigil", data: { reason } })
        }

        current = yield* Ref.get(body)
        const onset = onsetOf(current, yield* Ref.get(pressure), phase)
        if (onset !== null) {
          yield* saveBody(enterSleep(current, localBeat, dayIndex))
          yield* saveQueue(
            mergeSleepPlan(
              yield* Ref.get(queue),
              planSleep({ weekDue: dayIndex - current.reflectedDay >= WEEK }),
            ),
          )
          yield* saveResting(true)
          deps.log.emit({ type: "vigil.sleep.fell", source: "vigil", data: { reason: onset } })
          yield* sleepOneTask(dayIndex)
          return {
            asleep: true,
            sleepiness: sleepinessOf(phase, yield* Ref.get(pressure)),
            wakeEffort: 0,
          }
        }

        return {
          asleep: false,
          sleepiness: sleepinessOf(phase, yield* Ref.get(pressure)),
          wakeEffort: wakeEffortOf(phase, yield* Ref.get(pressure)),
        }
      })

    const lived = (work: { readonly tokens: number; readonly toolCalls: number }): Effect.Effect<void> =>
      Effect.gen(function* () {
        // A slept beat is charged to the night, never to the waking stretch.
        if (yield* Ref.get(resting)) return
        yield* saveBody(awakeBeatLived(yield* Ref.get(body), work.tokens, work.toolCalls))
        const counts = yield* backlog
        yield* savePressure(nextPressure(yield* Ref.get(pressure), { asleep: false, ...work, ...counts }, shape))
      })

    return { asleep: Ref.get(resting), begin, lived }
  })

/** The reserve a day keeps for consolidation, from its waking budget. */
export const sleepReserveOf = (dailyBudget: number): number =>
  Math.max(0, Number.isFinite(dailyBudget) ? dailyBudget : 0) * SLEEP_RESERVE_SHARE

/** Re-exported so the boot can read the same bounds the body acts on. */
export { BACKLOG_SPAN, EFFORT_SPAN, totalPressure }
