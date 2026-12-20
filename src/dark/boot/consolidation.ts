import { Cause, Effect, type Scope, type Semaphore } from "effect"
import { localDayIndex } from "../../vigil/mind/rhythm/moment"
import type { SelfDriftEvidence, Subconscious } from "../../vigil/mind/subconscious"
import type { EventLog } from "../logging/event-log"
import type { DayPage, Episode, Memory } from "../../vigil/mind/memory/store/memory"
import type { SelfModel } from "../../vigil/mind/identity/self-model"
import type { SleepModel } from "../../vigil/mind/sleep/model"
import { decay, nightly, rehearse, sweep, weekly } from "../../vigil/mind/sleep/sleep"

/** Last local day index that ran full day-rollover sleep consolidation. */
export const LAST_SLEEP_DAY_KEY = "sleep.last_day"

/** How many recent day pages self-evolution reads: a week of lived summaries. */
export const SELF_EVOLUTION_DAYS = 7

/** The written day pages self-evolution considers, oldest first. */
const recentDayPages = (memory: Memory): readonly DayPage[] =>
  memory
    .dayPages()
    .filter((page) => page.page !== null)
    .slice(-SELF_EVOLUTION_DAYS)

/** What self-evolution weighs: the day pages first, then the newest episodes, each tagged with its day. */
const selfDriftEvidence = (pages: readonly DayPage[], episodes: readonly Episode[]): readonly SelfDriftEvidence[] => [
  ...pages.map((page) => ({ day: page.day, text: page.page ?? "" })),
  ...episodes.map((episode) => ({ day: episode.day, text: episode.summary })),
]

export interface ConsolidationDeps {
  readonly memory: Memory
  readonly sleepModel: SleepModel
  readonly subconscious: Pick<Subconscious, "judgeLinks" | "judgeSelfDrift">
  readonly self: SelfModel
  readonly log: EventLog
  readonly scope: Scope.Scope
  /**
   * The room's one sleep permit, shared with the maintenance worker: a run
   * starts only when no other sleep work holds it, and never waits for it.
   */
  readonly semaphore: Semaphore.Semaphore
}

/**
 * Autonomic consolidation controller: triggers non-overlapping nightly
 * extraction + Snap linking every 5 undistilled episodes, runs full
 * day-rollover sleep (`nightly`, `decay`, `rehearse`, and 7-day `weekly`) when
 * the local day advances, and organically evolves the append-only self-model
 * when lived experience shifts who Vigil is.
 *
 * `today` is the local day being lived: its page stays a running digest, and
 * only days that have ended are written up - once, at rollover, never again.
 */
export const makeConsolidator = (deps: ConsolidationDeps) =>
  Effect.gen(function* () {
    return (livedTicks: number, today: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const dayIndex = localDayIndex(livedTicks)
        const lastDayRaw = deps.memory.readState(LAST_SLEEP_DAY_KEY)
        const lastDay = lastDayRaw === null ? 0 : Number(lastDayRaw)
        const dayRolled = Number.isFinite(lastDay) && dayIndex > lastDay
        const hasBatch = deps.memory.undistilledEpisodes(5).length >= 5
        if (!dayRolled && !hasBatch) return

        const trigger = dayRolled ? "day-rollover" : "continuous"
        const work = Effect.gen(function* () {
          const ports = {
            memory: deps.memory,
            model: deps.sleepModel,
            judgeLinks: deps.subconscious.judgeLinks,
            today: () => today,
          }
          const report = yield* nightly(ports)
          deps.log.emit({
            type: "vigil.sleep.nightly",
            source: "vigil",
            data: { days: report.days, notes: report.notes, links: report.links, trigger },
          })
          if (report.linkSummary !== undefined) {
            deps.log.emit({
              type: "sleep.links",
              source: "vigil",
              data: {
                related: report.linkSummary.related,
                contradicts: report.linkSummary.contradicts,
                source: report.linkSummary.source,
              },
            })
          }
          if (dayRolled) {
            const decayReport = yield* decay(ports)
            deps.log.emit({
              type: "vigil.sleep.decay",
              source: "vigil",
              data: { compressed: decayReport.compressed, archived: decayReport.archived, trigger },
            })
            const rehearsalReport = yield* rehearse(ports)
            deps.log.emit({
              type: "vigil.sleep.rehearsal",
              source: "vigil",
              data: { rehearsed: rehearsalReport.rehearsed, trigger },
            })
            if (dayIndex > 0 && dayIndex % 7 === 0) {
              const weeklyReport = yield* weekly(ports)
              deps.log.emit({
                type: "vigil.sleep.weekly",
                source: "vigil",
                data: { reflection: weeklyReport.reflection, merged: weeklyReport.merged, trigger },
              })
            }
            // Housekeeping closes the night: what expired is forgotten, what
            // was archived is compacted, and the file is checkpointed and
            // vacuumed so it stays bounded.
            const maintenance = sweep(deps.memory, new Date())
            deps.log.emit({
              type: "vigil.sleep.maintenance",
              source: "vigil",
              data: { ...maintenance, trigger },
            })
            deps.memory.writeState(LAST_SLEEP_DAY_KEY, String(dayIndex))
          }

          const currentSelf = deps.self.current()
          const recentEpisodes = deps.memory.recentEpisodes(5)
          const recentPages = recentDayPages(deps.memory)
          const evidence = selfDriftEvidence(recentPages, recentEpisodes)
          if (evidence.length > 0 && deps.sleepModel.evolveSelf !== undefined) {
            const shouldEvolve =
              currentSelf === null
                ? dayRolled || recentEpisodes.length >= 5
                : (yield* deps.subconscious.judgeSelfDrift({
                    selfModel: currentSelf.text,
                    evidence,
                  })).drifted
            if (shouldEvolve) {
              const evolved = yield* deps.sleepModel.evolveSelf(
                currentSelf?.text ?? null,
                recentEpisodes,
                recentPages,
              )
              if (evolved !== null) deps.self.revise(evolved)
            }
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() =>
              deps.log.emit({
                type: "vigil.sleep.nightly.failed",
                source: "vigil",
                data: { cause: Cause.pretty(cause), trigger },
              }),
            ),
          ),
        )

        // The permit is taken inside the forked fiber and released in its
        // ensuring, however the run ends - failed, finished or interrupted
        // with the life scope.
        yield* deps.semaphore
          .withPermitsIfAvailable(1)(work)
          .pipe(Effect.forkIn(deps.scope), Effect.asVoid)
      })
  })
