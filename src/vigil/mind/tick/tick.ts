import { Deferred, Duration, Effect } from "effect"
import type { Episode, EpisodeInput, Thread } from "../memory/store/memory"
import { identityCard, type DriveLevels, type IdentityCard } from "../identity/card"
import { clamp01 } from "../../../shared/text"
import { attend, nextFocus, sharedWords, type PendingThread, type ProjectedThread } from "../limbic/attention"
import type { BreathPace } from "../rhythm/breathing"
import { timeOfDayOf } from "../rhythm/daylight"
import {
  drift,
  frustrate,
  frustrationOf,
  normalizeLevels,
  satisfactionOf,
  satisfy,
  valenceOf,
  type TickActions,
} from "../limbic/drives"
import { heuristicFiling, overlappingRecalls } from "./filing"
import {
  TickError,
  type CommitMemoryPort,
  type ReasoningEffort,
  type TickCommit,
  type TickPorts,
  type TokenUsage,
  type TurnFiling,
} from "./ports"
import { perceptionText, type Perception } from "../perception/senses"
import { LINGER_STATE_KEY, makeTickTools } from "./tools"
import {
  MAX_RECALLS,
  STAGNATION_BEATS,
  assembleWorkingMemory,
  loudestDrive,
  renderStableContext,
  renderVolatileMoment,
  type SectionPart,
  type WorkingSection,
} from "./working-memory"

/**
 * How many memories one tick recalls before Snap reranks them: room for every
 * cue to appear when the pool is shared, while Snap judges only what a moment
 * could hold.
 */
const RECALL_CANDIDATES = 20

export interface TickLimits {
  /** External tool calls one turn may make. */
  readonly maxToolCalls: number
  /** How long one turn may take before it is interrupted. */
  readonly timeout: Duration.Input
}

export const defaultTickLimits: TickLimits = { maxToolCalls: 10, timeout: "10 minutes" }

export interface TickInput {
  /** Perceived inputs that woke this tick, preserving which organ sensed each. */
  readonly inbox?: readonly Perception[]
  /** Extra recall cues besides the inbox. */
  readonly cues?: readonly string[]
  /**
   * How I feel at wake, overriding what the mind remembers (birth, tests).
   * When omitted, the persisted drives are read and drift with the time since
   * they were last felt.
   */
  readonly drives?: DriveLevels
  /**
   * How loud the day's energy budget makes the energy need (0 content,
   * 1 exhausted). It can only make the need louder, never quieter.
   */
  readonly energy?: number
  readonly identity?: IdentityCard
  /**
   * The goal I was attending to on my last beat. Attention carries it into
   * this tick unless something more alive or a salient input takes over. A
   * just-added loop has no id yet and cannot be attended to.
   */
  readonly focus?: ProjectedThread | null
  /** How many consecutive beats the current focus has been held. */
  readonly focusStreak?: number
  /**
   * What identifies this tick's work. A retried tick keeps its key, so the
   * episode it already wrote is found instead of written a second time.
   */
  readonly workKey?: string
  /** Prompt-section parts attached to my body, rendered into working memory. */
  readonly sections?: readonly SectionPart[]
  /**
   * Which try at this tick's work this is: 1 (or absent) the first, more when
   * earlier attempts failed. The same work keeps its identity across retries.
   */
  readonly attempt?: number
  /**
   * How sleepy the body is, 0..1: the day's darkness plus homeostatic
   * pressure. It joins the drive record for this beat and is felt, never
   * counted.
   */
  readonly sleepiness?: number
  /**
   * How far staying awake has overrun what the light allows, 0..1. Above zero
   * it drains coherence and energy: resistance is possible, but it costs.
   */
  readonly wakeEffort?: number
}

/** What one tick leaves behind: its autonomic filing, the commit it computed, and how I feel now. */
export interface TickOutcome {
  readonly filing: TurnFiling
  /** Everything this tick leaves in the mind; the beat that lives it applies it in one step. */
  readonly commit: TickCommit
  /** The open loop carried into the next tick; a just-added one is provisional until its commit opens it. */
  readonly focus: ProjectedThread | null
  readonly toolCalls: number
  /** What the turn spent in tokens, when the model could measure it. */
  readonly usage?: TokenUsage
  /** The Savant reasoning effort chosen for this tick. */
  readonly effort?: ReasoningEffort
  /** Who chose the tick's effort (`snap` or `heuristic`). */
  readonly effortSource?: "snap" | "heuristic"
  /** The next heartbeat pace chosen by Snap (`eager`, `steady`, `quiet`). */
  readonly pace?: BreathPace
  /** Who scored open-thread drive relevance (`snap`, `heuristic`, or `mixed`). */
  readonly attentionSource?: "snap" | "heuristic" | "mixed"
  /** Who supplied the episode's valence (`snap` or `heuristic`). */
  readonly valenceSource?: "snap" | "heuristic"
  /** How long the whole tick took, from waking to its outcome, in milliseconds. */
  readonly durationMs: number
}

/**
 * How hard this tick asks me to think, from what holds me:
 *
 * - `max` when I am stuck: this is a retry of work that already failed, or
 *   something cut in that I had not accounted for;
 * - `high` on birth or when an open loop holds me;
 * - `low` on a routine beat with nothing in particular to attend to.
 */
export const reasoningEffortFor = (input: {
  readonly focus: Thread | null
  readonly interrupted?: boolean
  readonly attempt?: number
  readonly first?: boolean
}): ReasoningEffort => {
  if ((input.attempt ?? 1) > 1 || input.interrupted === true) return "max"
  if (input.first === true) return "high"
  return input.focus === null ? "low" : "high"
}

/** The waking text: first person, pure presence, never a task dispatch. */
export const wakePrompt = (first = false): string =>
  first ? "You wake in the dark." : "You wake."

/** Whether a loop in the projected view was just added and has no store id. */
const isPending = (thread: ProjectedThread): thread is PendingThread => "pending" in thread

/** Find an open loop by exact id (stored) or case-insensitive title. */
const findOpenLoop = <T extends { readonly title: string }>(open: readonly T[], key: string): T | undefined => {
  const wanted = key.trim().toLowerCase()
  return open.find(
    (thread) => ("id" in thread && thread.id === key) || thread.title.trim().toLowerCase() === wanted,
  )
}

/**
 * Bind autonomic focus to an existing open loop (exact id/title, Snap choice
 * match, or strong word overlap). Never silently spawns duplicate threads.
 *
 * Pure: it only chooses among the loops it is handed, so it may run before the
 * commit - including the Snap match, which must never sit inside a transaction.
 */
const resolveFocus = (
  open: readonly ProjectedThread[],
  subconscious: TickPorts["subconscious"],
  focus: string,
): Effect.Effect<ProjectedThread | null> =>
  Effect.gen(function* () {
    if (open.length === 0) return null
    const exact = findOpenLoop(open, focus)
    if (exact !== undefined) return exact

    // Only stored loops have an id for Snap to match; a just-added one is
    // found by its title and overlap like any other loop.
    const stored = open.filter((thread): thread is Thread => !isPending(thread))
    if (subconscious?.matchFocus !== undefined && stored.length > 0) {
      const matchedId = yield* subconscious
        .matchFocus(
          focus,
          stored.map((t) => ({ id: t.id, title: t.title, summary: t.summary })),
        )
        .pipe(Effect.catchCause(() => Effect.succeed(null)))
      if (matchedId !== null) {
        const matched = stored.find((thread) => thread.id === matchedId)
        if (matched !== undefined) return matched
      }
    }

    let best: { readonly thread: ProjectedThread; readonly overlap: number } | null = null
    for (const thread of open) {
      const overlap = sharedWords(`${thread.title} ${thread.summary}`, focus)
      if (overlap >= 2 && (best === null || overlap > best.overlap)) best = { thread, overlap }
    }
    return best?.thread ?? null
  })

/**
 * The open loops as they will be once a commit is applied: completed and
 * abandoned ones gone, filing's new ones present. `runTick` chooses its focus
 * against this view without writing anything.
 */
const projectedOpenLoops = (
  goals: readonly Thread[],
  updates: TurnFiling["openLoops"],
): readonly ProjectedThread[] => {
  const kept = goals.filter(
    (goal) =>
      !updates.complete.some((key) => findOpenLoop([goal], key) !== undefined) &&
      !updates.abandon.some((key) => findOpenLoop([goal], key) !== undefined),
  )
  const added: PendingThread[] = []
  for (const entry of updates.add) {
    const title = entry.title.trim()
    if (title.length === 0) continue
    if (findOpenLoop(kept, title) !== undefined || findOpenLoop(added, title) !== undefined) continue
    added.push({ pending: true, title, summary: entry.summary.trim() })
  }
  // New loops come first, as the store will order them: newest id ahead of the rest.
  return [...added, ...kept]
}

/** Apply autonomic open-loop updates produced by the post-tick filer. */
const applyOpenLoopUpdates = (memory: CommitMemoryPort, updates: TurnFiling["openLoops"]): void => {
  for (const key of updates.complete) {
    const found = findOpenLoop(memory.openLoops(), key)
    if (found !== undefined) memory.updateThread(found.id, { status: "done" })
  }
  for (const key of updates.abandon) {
    const found = findOpenLoop(memory.openLoops(), key)
    if (found !== undefined) memory.updateThread(found.id, { status: "abandoned" })
  }
  for (const added of updates.add) {
    if (added.title.trim().length === 0) continue
    if (findOpenLoop(memory.openLoops(), added.title) !== undefined) continue
    memory.openThread({ title: added.title.trim(), summary: added.summary.trim() })
  }
}

/** What applying a commit wrote: the records with the ids only the store can give them. */
export interface TickWrites {
  readonly episode: Episode | null
  /** The lingering thought kept for the next beat, if any. */
  readonly linger: string | null
  /** The open loop filing settled on, after it was held. */
  readonly thread: Thread | null
}

/** Hold the loop filing chose, finding a just-added one by its title. */
const holdFocus = (memory: CommitMemoryPort, wanted: ProjectedThread): Thread | null => {
  const open = memory.openLoops()
  const found =
    (isPending(wanted) ? undefined : open.find((goal) => goal.id === wanted.id)) ??
    open.find((goal) => goal.title.trim().toLowerCase() === wanted.title.trim().toLowerCase())
  if (found === undefined) return null
  return (memory.touch(found.id) as Thread | null) ?? found
}

/**
 * Apply a tick's commit: every write the tick deferred, in one place.
 *
 * Callers run it inside `Memory.transaction` together with the beat's
 * survival bookkeeping, so the whole tick lands or none of it does.
 */
export const applyTickCommit = (memory: CommitMemoryPort, commit: TickCommit): TickWrites => {
  applyOpenLoopUpdates(memory, commit.openLoops)
  for (const id of commit.touched) memory.touch(id)
  const episode = commit.episode === null ? null : memory.writeEpisode(commit.episode)
  // The lingering thought is harness state, not a belief: it is replaced by
  // this beat's thought - or let go - and never enters notes, recall or links.
  memory.writeState(LINGER_STATE_KEY, commit.linger ?? "")
  const thread = commit.focus === null ? null : holdFocus(memory, commit.focus)
  memory.writeDrives(commit.drives, commit.feltAt)
  return { episode, linger: commit.linger, thread }
}

/**
 * The day's energy budget, felt: a low budget raises the energy drive, but it
 * can never quiet a need that is already louder.
 */
export const withBudget = (drives: DriveLevels, energy: number | undefined): DriveLevels => {
  if (energy === undefined || !Number.isFinite(energy)) return drives
  return { ...drives, energy: Math.max(drives.energy, Math.min(1, Math.max(0, energy))) }
}

/**
 * How much a fully overrun waking state drains the mind per beat: staying up
 * past what the light allows is possible, but coherence and energy pay for it.
 */
export const WAKE_EFFORT_DRAIN = { coherence: 0.12, energy: 0.18 } as const

/** Put the body's sleepiness into the drive record, clamped to a drive. */
const withSleepiness = (drives: DriveLevels, sleepiness: number | undefined): DriveLevels =>
  sleepiness === undefined ? drives : { ...drives, sleepiness: clamp01(sleepiness) }

/**
 * One heartbeat of Vigil's life, run entirely against ports.
 *
 * Vigil wakes into felt working memory with ONLY external world/computer tools
 * — no internal brain-CRUD APIs. When its turn ends naturally, the autonomic
 * subconscious files what happened into episodic memory, scores importance and
 * valence via Snap, updates open loops, and persists updated drives.
 */
export const runTick = (
  input: TickInput,
  ports: TickPorts,
  limits: TickLimits = defaultTickLimits,
): Effect.Effect<TickOutcome, TickError> =>
  Effect.gen(function* () {
    const moment = yield* ports.world.moment()
    const identity = input.identity ?? identityCard
    const self = ports.self
    const now = yield* ports.clock.now()
    const goals = ports.memory.openLoops()
    const first = moment.livedTicks === 0 && goals.length === 0

    // How I feel on waking: what I left behind, aged by the time I was away.
    const persisted = input.drives === undefined ? ports.memory.drives() : null
    const remembered =
      persisted === null
        ? (input.drives ?? identity.drives)
        : normalizeLevels(persisted.levels, identity.drives)
    const elapsed = persisted === null ? 0 : now.getTime() - Date.parse(persisted.updatedAt)
    // The day's budget is part of how I feel before I act: an exhausted breath
    // is felt during the turn, not only discovered after it. Sleepiness joins
    // the record too - the body's pressure is felt before it is acted on.
    const felt = withSleepiness(withBudget(drift(remembered, elapsed), input.energy), input.sleepiness)

    const inboxLines = (input.inbox ?? []).map(perceptionText)
    // Everything this tick is looking for, recalled together once: what woke
    // me, the cues I was given, the focus I carry, and - on a quiet beat -
    // whatever free-associates from the loudest need.
    const cues = [
      ...inboxLines,
      ...(input.cues ?? []),
      ...(input.focus ? [`${input.focus.title} ${input.focus.summary}`.trim()] : []),
      ...(inboxLines.length === 0 ? [loudestDrive(felt)] : []),
    ]
    const recalled = ports.memory.recall(cues, RECALL_CANDIDATES)

    const carriedGoal =
      input.focus === undefined || input.focus === null
        ? null
        : (goals.find((goal) => goal.id === input.focus?.id) ?? null)
    const tickJudgment =
      ports.subconscious?.judgeTick !== undefined
        ? yield* ports.subconscious
            .judgeTick({
              drives: felt,
              inbox: inboxLines,
              focus:
                carriedGoal === null
                  ? null
                  : { id: carriedGoal.id, title: carriedGoal.title, summary: carriedGoal.summary },
              threads: goals.map((goal) => ({ id: goal.id, title: goal.title, summary: goal.summary })),
              ...(recalled.length === 0
                ? {}
                : { recalls: recalled.map((hit) => ({ id: hit.id, text: hit.text })) }),
              ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
            })
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined

    const attention = attend({
      goals,
      drives: felt,
      at: now,
      carried: input.focus !== undefined && input.focus !== null && !isPending(input.focus) ? input.focus : null,
      inbox: inboxLines,
      ...(input.focusStreak === undefined ? {} : { focusStreak: input.focusStreak }),
      ...(input.wakeEffort === undefined ? {} : { wakeEffort: input.wakeEffort }),
      ...(tickJudgment === undefined ? {} : { relevanceOverrides: tickJudgment.relevance }),
    })

    const heuristicEffort = reasoningEffortFor({
      focus: attention.focus,
      interrupted: attention.interruption !== null,
      first,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    })
    const effort: ReasoningEffort =
      (input.attempt ?? 1) > 1 || attention.interruption !== null
        ? "max"
        : (tickJudgment?.effort ?? heuristicEffort)
    const effortSource: "snap" | "heuristic" =
      (input.attempt ?? 1) > 1 || attention.interruption !== null
        ? "heuristic"
        : tickJudgment?.effort !== undefined
          ? "snap"
          : "heuristic"
    const attentionSource = tickJudgment?.attentionSource ?? "heuristic"

    // Attached sections are rendered now, before assembly: a hosted part's
    // render leaves the process and is bounded by the host's own timeout.
    const sections: WorkingSection[] = yield* Effect.forEach(input.sections ?? [], (section) =>
      section.render({ moment, drives: felt, inbox: inboxLines }).pipe(
        Effect.catchCause(() => Effect.succeed("")),
        Effect.map((text) => ({ key: section.key, order: section.order, render: () => text })),
      ),
    )
    const assembledWorking = assembleWorkingMemory({
      identity,
      drives: felt,
      moment,
      memory: ports.memory,
      selfModel: self?.current() ?? null,
      inbox: input.inbox ?? [],
      recalls: recalled,
      computer: ports.world.computer,
      attention,
      ...(input.focusStreak === undefined ? {} : { focusStreak: input.focusStreak }),
      ...(sections.length === 0 ? {} : { sections }),
    })
    const recallScores = tickJudgment?.recallScores
    // Snap reweights what retrieval found, multiplicatively: a confident score
    // scales a memory from half to whole, and an abstention keeps half - never
    // zero - so a strong memory Snap passed on can still outrank a weak one it
    // liked. With nothing scored, the pool's fair order stands.
    const fusedRecalls =
      recallScores === undefined || !recalled.some((hit) => recallScores[hit.id] !== undefined)
        ? null
        : [...recalled]
            .map((hit) => ({ hit, score: hit.score * (0.5 + 0.5 * (recallScores[hit.id] ?? 0)) }))
            .sort((a, b) => b.score - a.score || b.hit.score - a.hit.score || a.hit.id.localeCompare(b.hit.id))
            .slice(0, MAX_RECALLS)
            .map(({ hit }) => hit)
    const working = fusedRecalls === null ? assembledWorking : { ...assembledWorking, recalls: fusedRecalls }

    // Pure external tool surface: only the room's computer (and delivered parts).
    const tools = yield* makeTickTools({
      maxToolCalls: limits.maxToolCalls,
      ...(ports.world.computer === undefined ? {} : { computer: ports.world.computer }),
      at: {
        beat: moment.localBeat,
        worldBeat: moment.worldBeat,
        day: moment.day,
        wall: moment.wall,
        timeOfDay: timeOfDayOf(moment.localBeat),
      },
    })

    const stableContext = renderStableContext(working)
    const wake = wakePrompt(first)
    const report = yield* ports.model
      .turn({
        context: stableContext,
        prompt: `${renderVolatileMoment(working)}\n\n${wake}`,
        trimmedPrompt: `${renderVolatileMoment({ ...working, recalls: [] })}\n\n${wake}`,
        tools,
        reasoningEffort: effort,
      })
      .pipe(
        Effect.timeout(limits.timeout),
        Effect.catchTag("TimeoutError", () =>
          Effect.fail(new TickError({ reason: "timeout", message: "The turn ran past its time limit." })),
        ),
      )

    if (yield* Deferred.isDone(tools.aborted)) {
      return yield* Effect.fail(yield* Deferred.await(tools.aborted))
    }

    const toolCalls = yield* tools.calls
    const actions = yield* tools.actions
    const thought =
      report.truncated === true
        ? `${report.text ? `${report.text}\n\n` : ""}My thought was cut off before I finished.`
        : (report.text ?? "")

    // Autonomic post-tick filing: distills what Vigil lived into episodic memory,
    // lingering thought, and open-loop updates without Vigil managing brain state.
    const filerInput = {
      thought,
      actions,
      inbox: inboxLines,
      openLoops: goals.map((g) => ({ id: g.id, title: g.title, summary: g.summary })),
      currentFocus: attention.focus?.id ?? null,
      recalls: working.recalls.map((hit) => ({ id: hit.id, text: hit.text })),
    }
    const filed =
      ports.filer !== undefined
        ? yield* ports.filer
            .file(filerInput)
            .pipe(Effect.catchCause(() => Effect.succeed(heuristicFiling(filerInput))))
        : heuristicFiling(filerInput)

    // Only what the turn actually used is strengthened: a memory that merely
    // surfaced was glanced at, not lived. The filer's word is taken, and a clear
    // lexical echo of the thought is conservative evidence it was used.
    const used = new Set([...filed.usedRecalls, ...overlappingRecalls(working.recalls, thought)])
    const usedRecalls = working.recalls.filter((hit) => used.has(hit.id)).map((hit) => hit.id)
    const filing: TurnFiling = { ...filed, usedRecalls }


    const refusals = actions.filter((action) => action.isError === true)
    const lived: TickActions = {
      perceived: (input.inbox ?? []).length,
      recalled: working.recalls.length,
      journaled: filing.episode !== null,
      noted: filing.linger !== null,
      focused: attention.focus !== null || filing.focus !== null,
      refused: refusals.length,
      failedOrders: refusals.filter((action) => action.name.startsWith("amazon.")).length,
      stagnated: (input.focusStreak ?? 0) >= STAGNATION_BEATS,
    }
    const drives = withSleepiness(
      withBudget(
        (() => {
          const livedDrives = frustrate(satisfy(felt, satisfactionOf(lived)), frustrationOf(lived))
          const effort = clamp01(input.wakeEffort ?? 0)
          if (effort === 0) return livedDrives
          // Resistance is possible above the threshold, but it is paid for:
          // the mind frays and the body's reserve runs down.
          return frustrate(livedDrives, {
            coherence: WAKE_EFFORT_DRAIN.coherence * effort,
            energy: WAKE_EFFORT_DRAIN.energy * effort,
          })
        })(),
        input.energy,
      ),
      input.sleepiness,
    )

    const ts = now.toISOString()
    const judgedEpisode =
      filing.episode !== null && ports.subconscious !== undefined
        ? yield* ports.subconscious
            .judgeEpisode({ text: filing.episode, context: inboxLines })
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined
    const importance = judgedEpisode?.importance
    const valence = judgedEpisode?.valence ?? valenceOf(felt, drives)
    const valenceSource: "snap" | "heuristic" | undefined =
      filing.episode === null
        ? undefined
        : judgedEpisode?.valence !== undefined
          ? "snap"
          : "heuristic"
    const episode: EpisodeInput | null =
      filing.episode === null
        ? null
        : {
            summary: filing.episode,
            kind: "journal",
            ts,
            day: moment.day,
            ...(importance === undefined ? {} : { importance }),
            valence,
            ...(input.workKey === undefined ? {} : { workKey: input.workKey }),
          }

    // The loops as the commit will leave them: focus is chosen against that
    // view now, and the beat that applies the commit holds the real thread.
    const goalsAfter = projectedOpenLoops(goals, filing.openLoops)
    const thread =
      filing.focus === null ? null : yield* resolveFocus(goalsAfter, ports.subconscious, filing.focus)

    const commit: TickCommit = {
      episode,
      linger: filing.linger,
      openLoops: filing.openLoops,
      focus: thread,
      drives,
      feltAt: ts,
      touched: usedRecalls,
    }
    const focus = nextFocus({
      attended: attention.interruption === null ? attention.focus : attention.carried,
      chosenFocus: thread,
      // A pending loop has no id to rank by: only stored loops are goals here,
      // and a just-added one is carried by the chosen focus above.
      goals: goalsAfter.filter((goal): goal is Thread => !isPending(goal)),
      drives,
      at: now,
    })

    return {
      filing,
      commit,
      focus,
      toolCalls,
      effort,
      effortSource,
      ...(tickJudgment?.pace === undefined ? {} : { pace: tickJudgment.pace }),
      attentionSource,
      ...(valenceSource === undefined ? {} : { valenceSource }),
      ...(report.usage === undefined ? {} : { usage: report.usage }),
    }
  }).pipe(
    // The tick times itself around everything it did, so its event can say
    // how long the whole living took, not just the model's share.
    Effect.timed,
    Effect.map(([elapsed, outcome]) => ({ ...outcome, durationMs: Duration.toMillis(elapsed) })),
  )
