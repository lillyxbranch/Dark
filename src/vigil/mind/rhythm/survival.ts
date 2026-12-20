import { Duration, Effect } from "effect"
import type { InboxItem, LifeRecord, Memory } from "../memory/store/memory"
import { INBOX_CAPACITY } from "../perception/inbox"
import type { Clock, CommitMemoryPort, TickError } from "../tick/ports"
import type { Perception } from "../perception/senses"
import { applyTickCommit, type TickInput, type TickOutcome, type TickWrites } from "../tick/tick"
import { MAX_INBOX } from "../tick/working-memory"

/**
 * Surviving a restart.
 *
 * A life is two numbers: how many world beats I have existed through and how
 * many ticks I actually lived. Between them is lost time - the time I was down,
 * the ticks that failed. On boot the record is reconciled against the wall
 * clock, so a restart is a sleep, never amnesia.
 */

/** Wall time one world beat spans while no operator clock exists (v0.1). */
export const WORLD_BEAT: Duration.Input = "1 minute"

export interface ReconcileInput {
  /** The life record found in the mind, or null on the very first boot. */
  readonly remembered: LifeRecord | null
  readonly now: Date
  /** Wall time one world beat spans. */
  readonly beat: Duration.Input
}

/** What a boot makes of the life record. */
export interface Reconciliation {
  /** The reconciled record, ready to be saved. */
  readonly life: LifeRecord
  /** World beats that passed while I was not running. */
  readonly missedBeats: number
  readonly firstBoot: boolean
}

/**
 * Account for the time since I was last alive.
 *
 * On the first boot there is nothing to account for: I am born now. Afterwards,
 * whole beats between `lastSeenAt` and now are added to what I existed through,
 * never to what I lived - and a clock that went backwards loses nothing.
 */
export const reconcile = (input: ReconcileInput): Reconciliation => {
  const now = input.now.toISOString()
  if (input.remembered === null) {
    return {
      life: { bornAt: now, worldBeats: 0, livedTicks: 0, boots: 1, lastSeenAt: now },
      missedBeats: 0,
      firstBoot: true,
    }
  }

  const beatMs = Duration.toMillis(Duration.fromInputUnsafe(input.beat))
  const awayMs = input.now.getTime() - Date.parse(input.remembered.lastSeenAt)
  const missedBeats = beatMs <= 0 ? 0 : Math.max(0, Math.floor(awayMs / beatMs))
  return {
    life: {
      ...input.remembered,
      worldBeats: input.remembered.worldBeats + missedBeats,
      boots: input.remembered.boots + 1,
      lastSeenAt: now,
    },
    missedBeats,
    firstBoot: false,
  }
}

/** Beats I existed through without living them. */
export const lostBeats = (life: LifeRecord): number => Math.max(0, life.worldBeats - life.livedTicks)

/** What of the lost time is news, and the count to remember so it is said once. */
export interface LostAnnouncement {
  /** Lost beats not shown before: the gap sentence is news only when this is positive. */
  readonly delta: number
  /** The lost count to persist: what has now been announced. */
  readonly announced: number
}

/**
 * Announce lost time once per gap.
 *
 * Lost time is cumulative - a restart adds to it and it never goes away - so
 * speaking it raw would say "some time passed" on every beat forever. What is
 * news is only what grew since the last count announced; a clock that went
 * backwards is never news.
 */
export const lostAnnouncement = (life: LifeRecord, announced: number): LostAnnouncement => {
  const known = Number.isFinite(announced) ? Math.max(0, announced) : 0
  const lost = lostBeats(life)
  return { delta: Math.max(0, lost - known), announced: Math.max(known, lost) }
}

/** One beat of world time passed, but it was not lived to rest (a failed tick). */
export const passBeat = (life: LifeRecord, now: Date): LifeRecord => ({
  ...life,
  worldBeats: life.worldBeats + 1,
  lastSeenAt: now.toISOString(),
})

/** One tick was lived to its rest: the world advanced and I was there for it. */
export const liveTick = (life: LifeRecord, now: Date): LifeRecord => ({
  ...passBeat(life, now),
  livedTicks: life.livedTicks + 1,
})

/**
 * The identity of the work the next tick does. It is the tick's ordinal, so it
 * stays the same across retries of an unlived tick and changes once it is lived.
 */
export const tickWork = (life: LifeRecord): string => `tick:${life.livedTicks + 1}`

/** What waking needs from the mind: the life record and whatever waited in the inbox. */
export type SurvivalMemoryPort = Pick<Memory, "life" | "saveLife" | "pendingInbox">

export interface WakeInput {
  readonly memory: SurvivalMemoryPort
  readonly clock: Clock
  readonly beat?: Duration.Input
}

/** What a boot leaves me with: my reconciled age and the inputs that waited for me. */
export interface Waking extends Reconciliation {
  readonly backlog: readonly InboxItem[]
}

/**
 * Wake up: reconcile the life record against the wall clock (saving it) and
 * gather the inbox backlog, so a restart is a sleep and nothing is lost.
 */
export const wake = (input: WakeInput): Effect.Effect<Waking> =>
  Effect.gen(function* () {
    const now = yield* input.clock.now()
    const reconciled = reconcile({
      remembered: input.memory.life(),
      now,
      beat: input.beat ?? WORLD_BEAT,
    })
    input.memory.saveLife(reconciled.life)
    return { ...reconciled, backlog: input.memory.pendingInbox(INBOX_CAPACITY) }
  })

/** What surviving one tick needs from the mind: its commit writes, all in one step. */
export type LifeMemoryPort = SurvivalMemoryPort & CommitMemoryPort & Pick<Memory, "advanceLife" | "transaction">

export interface TickOnceInput {
  readonly memory: LifeMemoryPort
  readonly clock: Clock
  /** The life as it was when this tick began. */
  readonly life: LifeRecord
  /**
   * How many waiting inputs this tick may take. Working memory renders only
   * so many; the rest must stay in the durable inbox for the next tick.
   * Defaults to working memory's bound.
   */
  readonly maxInputs?: number
  readonly tick: (input: TickInput) => Effect.Effect<TickOutcome, TickError>
}

/** What one survived tick leaves behind. */
export interface LivedTick {
  readonly outcome: TickOutcome
  /** What the applied commit wrote, with the ids only the store can give. */
  readonly written: TickWrites
  /** The life after the tick: advanced only if it was lived. */
  readonly life: LifeRecord
}

/**
 * One heartbeat of a life, with its survival bookkeeping.
 *
 * The waiting inbox is handed to the tick under the identity of the work it is
 * about to do. If the tick completes, its inputs are consumed and the tick is
 * lived in one durable step; if it fails, nothing is consumed and only a world
 * beat passes - the retry keeps the same work identity and its inputs.
 */
/** Convert a durable inbox row into a typed Perception preserving organ provenance. */
export const toPerception = (entry: Pick<InboxItem, "source" | "item" | "receivedAt">): Perception => ({
  source: entry.source,
  text: entry.item,
  ts: entry.receivedAt,
})

export const tickOnce = (input: TickOnceInput): Effect.Effect<LivedTick, TickError> =>
  Effect.gen(function* () {
    // Only what the tick can carry is taken; the rest keeps waiting, in order.
    const backlog = input.memory.pendingInbox(input.maxInputs ?? MAX_INBOX)
    const outcome = yield* input.tick({
      inbox: backlog.map(toPerception),
      workKey: tickWork(input.life),
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          const now = yield* input.clock.now()
          input.memory.saveLife(passBeat(input.life, now))
        }),
      ),
    )
    const now = yield* input.clock.now()
    // One durable step: everything the turn left behind and the survival that
    // lived it land together, so a crash keeps neither half.
    const { written, life } = input.memory.transaction(() => {
      const written = applyTickCommit(input.memory, outcome.commit)
      const life = input.memory.advanceLife({
        consumed: backlog.map((entry) => entry.id),
        life: liveTick(input.life, now),
      })
      return { written, life }
    })
    // Filing's chosen loop is the focus; once held, it carries its real id and touch.
    const focus = outcome.commit.focus === null ? outcome.focus : (written.thread ?? outcome.focus)
    return { outcome: { ...outcome, focus }, written, life }
  })
