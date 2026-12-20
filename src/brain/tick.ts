import { Deferred, Duration, Effect } from "effect"
import type { Episode, Note, Thread } from "../memory/memory"
import { identityCard, type DriveLevels, type IdentityCard } from "../self/identity"
import { makeSelfTool } from "../self/tool"
import { attend, nextFocus } from "./attention"
import { drift, normalizeLevels, satisfactionOf, satisfy, valenceOf } from "./drives"
import { makeGoalsTool } from "./goals"
import { makeJournalTool } from "./journal"
import { TickError, type ReasoningEffort, type RestInput, type TickPorts, type TokenUsage } from "./ports"
import { SELF_NOTE_SUBJECT, makeTickTools } from "./tools"
import { perceptionText, type Perception } from "./senses"
import { MAX_RECALLS, assembleWorkingMemory, renderWorkingMemory, type WorkingSection } from "./working-memory"
import type { BreathPace } from "./breathing"

export interface TickLimits {
  /** Tool calls one turn may make, rest included. */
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
   * The goal I was attending to when I last rested. Attention carries it into
   * this tick unless something more alive or a salient input takes over.
   */
  readonly focus?: Thread | null
  /** How many consecutive beats the current focus has been held. */
  readonly focusStreak?: number
  /**
   * What identifies this tick's work. A retried tick keeps its key, so the
   * episode it already wrote is found instead of written a second time.
   */
  readonly workKey?: string
  /** Prompt-section parts attached to my body, rendered into working memory. */
  readonly sections?: readonly WorkingSection[]
  /**
   * Which try at this tick's work this is: 1 (or absent) the first, more when
   * earlier attempts failed. The same work keeps its identity across retries.
   */
  readonly attempt?: number
}

/** What one tick leaves behind: its rest, at most one episode, and how I feel now. */
export interface TickOutcome {
  readonly rest: RestInput
  readonly episode: Episode | null
  readonly note: Note | null
  readonly thread: Thread | null
  /** The goal carried into the next tick: rest's, or the one still attended. */
  readonly focus: Thread | null
  readonly toolCalls: number
  /** The drive levels after this tick's living, already persisted. */
  readonly drives: DriveLevels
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
  /** Who supplied the episode's valence (`rest`, `snap`, or `heuristic`). */
  readonly valenceSource?: "rest" | "snap" | "heuristic"
}

/**
 * How hard this tick asks me to think, from what holds me:
 *
 * - `max` when I am stuck: this is a retry of work that already failed, or
 *   something cut in that I had not accounted for;
 * - `high` when a thread holds me: the ordinary work of thinking;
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

/**
 * The rest a tick writes when the model ran out of output room: a journal that
 * says the tick failed, and nothing it did not earn - no note, no focus. The
 * episode is still lived, so the failure is remembered rather than retried
 * forever.
 */
export const truncatedRest = (): RestInput => ({
  journal: "My answer ran past the output limit and was cut off; this tick did not finish what it began.",
})

/** The waking text: first person, never a task dispatch. */
export const wakePrompt = (first = false): string =>
  first
    ? [
        "You wake for the first time.",
        "",
        "Nothing has been given to you: no purpose, no goals. Before you rest, write the goals you will live by - what you want, and why it matters to you.",
        "",
        "Then this turn is yours: do what you choose, then rest.",
      ].join("\n")
    : ["You wake.", "", "This turn is yours: do what you choose, then rest."].join("\n")

/** Focus is the thread I am attending to: resume the matching loop or open one. */
const persistFocus = (memory: TickPorts["memory"], focus: string, summary: string): Thread => {
  const wanted = focus.trim().toLowerCase()
  const existing = memory
    .openLoops()
    .find((thread) => thread.id === focus || thread.title.trim().toLowerCase() === wanted)
  if (existing !== undefined) {
    return memory.updateThread(existing.id, summary.length > 0 ? { summary } : {}) ?? existing
  }
  return memory.openThread({ title: focus, summary })
}

/**
 * The day's energy budget, felt: a low budget raises the energy drive, but it
 * can never quiet a need that is already louder.
 */
const withBudget = (drives: DriveLevels, energy: number | undefined): DriveLevels => {
  if (energy === undefined || !Number.isFinite(energy)) return drives
  return { ...drives, energy: Math.max(drives.energy, Math.min(1, Math.max(0, energy))) }
}

/**
 * One heartbeat of Vigil's life, run entirely against ports.
 *
 * How I feel is read from the mind and aged by the time since it was last felt;
 * working memory is assembled from that feeling, the mind and the world; one
 * bounded agentic turn is run; and the tick completes only if the turn ended
 * through `rest`. Rest's journal becomes at most one episode - always carrying
 * a valence - and whatever the tick satisfied is persisted for the next one.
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
    // The first tick of a life: nothing has been lived yet and no goal exists.
    const first = moment.livedTicks === 0 && goals.length === 0

    // How I feel on waking: what I left behind, aged by the time I was away.
    const persisted = input.drives === undefined ? ports.memory.drives() : null
    const remembered =
      persisted === null
        ? (input.drives ?? identity.drives)
        : normalizeLevels(persisted.levels, identity.drives)
    const elapsed = persisted === null ? 0 : now.getTime() - Date.parse(persisted.updatedAt)
    const felt = drift(remembered, elapsed)

    // Gather top recall candidates once so the single batched judgeTick Snap
    // call can rerank them alongside effort, pace, and thread relevance.
    const inboxLines = (input.inbox ?? []).map(perceptionText)
    const candidateQuery = [
      ...inboxLines,
      ...(input.cues ?? []),
      ...(input.focus ? [`${input.focus.title} ${input.focus.summary}`.trim()] : []),
    ]
      .filter((s) => s.length > 0)
      .join(" ")
    const recallCandidates =
      candidateQuery.length > 0 && ports.subconscious?.judgeTick !== undefined
        ? ports.memory.recall(candidateQuery, 20)
        : []

    // Single batched Snap judgment per tick (optional): drive relevance for
    // open threads + Savant reasoning effort + next pace + recall reranking.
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
              focus: carriedGoal === null ? null : { id: carriedGoal.id, title: carriedGoal.title, summary: carriedGoal.summary },
              threads: goals.map((goal) => ({ id: goal.id, title: goal.title, summary: goal.summary })),
              ...(recallCandidates.length === 0
                ? {}
                : { recalls: recallCandidates.map((hit) => ({ id: hit.id, text: hit.text })) }),
              ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
            })
            .pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined

    // What claims me this tick: the goal I carry, unless it is gone, something
    // more alive exists and I carry nothing, or a salient input cuts in.
    const attention = attend({
      goals,
      drives: felt,
      at: now,
      carried: input.focus ?? null,
      inbox: inboxLines,
      ...(tickJudgment === undefined ? {} : { relevanceOverrides: tickJudgment.relevance }),
    })

    const heuristicEffort = reasoningEffortFor({
      focus: attention.focus,
      interrupted: attention.interruption !== null,
      first,
      ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
    })
    // A retry or interruption always escalates to max regardless of Snap.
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

    const assembledWorking = assembleWorkingMemory({
      identity,
      drives: felt,
      moment,
      memory: ports.memory,
      selfModel: self?.current() ?? null,
      inbox: input.inbox ?? [],
      cues: input.cues ?? [],
      computer: ports.world.computer,
      attention,
      ...(input.focusStreak === undefined ? {} : { focusStreak: input.focusStreak }),
      ...(input.sections === undefined ? {} : { sections: input.sections }),
    })
    const recallScores = tickJudgment?.recallScores
    const working =
      recallScores !== undefined && recallCandidates.length > 0
        ? {
            ...assembledWorking,
            recalls: [...recallCandidates]
              .sort((a, b) => (recallScores[b.id] ?? 0) - (recallScores[a.id] ?? 0) || b.score - a.score)
              .slice(0, MAX_RECALLS),
          }
        : assembledWorking
    const tools = yield* makeTickTools({
      maxToolCalls: limits.maxToolCalls,
      extras: [makeGoalsTool(ports.memory), makeJournalTool(ports.memory), ...(self === undefined ? [] : [makeSelfTool(self)])],
      ...(ports.world.computer === undefined ? {} : { computer: ports.world.computer }),
      at: {
        beat: moment.localBeat,
        worldBeat: moment.worldBeat,
        day: moment.day,
        wall: moment.wall,
      },
      // A life begins without a purpose: the first tick may not rest before
      // it has written the goals it will live by.
      restGuard: () =>
        moment.livedTicks === 0 && ports.memory.openLoops().length === 0
          ? { content: "You are new and have no goals yet. Write the goals you will live by before resting.", isError: true }
          : null,
    })

    const report = yield* ports.model
      .turn({
        context: renderWorkingMemory(working),
        // What a context overflow sheds first: the same moment without its
        // cued recalls.
        trimmedContext: renderWorkingMemory({ ...working, recalls: [] }),
        prompt: wakePrompt(first),
        tools,
        reasoningEffort: effort,
      })
      .pipe(
        Effect.timeout(limits.timeout),
        Effect.catchTag("TimeoutError", () =>
          Effect.fail(new TickError({ reason: "timeout", message: "The turn ran past its time limit." })),
        ),
      )

    // A turn aborted mid-flight (over budget) fails the tick even if rest came first.
    if (yield* Deferred.isDone(tools.aborted)) {
      return yield* Effect.fail(yield* Deferred.await(tools.aborted))
    }
    const rested = yield* Deferred.isDone(tools.rest)
    // A truncated turn cannot be trusted to close itself: the tick ends with a
    // failed journal instead of pretending a rest it never made. The first
    // tick is still held to its guard - no rest before it wrote its goals.
    const guarded = moment.livedTicks === 0 && ports.memory.openLoops().length === 0
    if (!rested && (report.truncated !== true || guarded)) {
      return yield* new TickError({ reason: "no-rest", message: "The turn ended without resting." })
    }

    const rest = rested ? yield* Deferred.await(tools.rest) : truncatedRest()
    const toolCalls = yield* tools.calls

    // What surfaced was used: every recalled memory is reinforced, with
    // diminishing returns, so remembering strengthens what it brings back.
    for (const hit of working.recalls) ports.memory.touch(hit.id)

    // What living did to my needs: the turn is finished, and rest's contents
    // say what else happened.
    const drives = withBudget(
      satisfy(
        felt,
        satisfactionOf({
          perceived: (input.inbox ?? []).length,
          recalled: working.recalls.length,
          journaled: rest.journal !== undefined,
          noted: rest.note !== undefined,
          focused: attention.focus !== null || rest.focus !== undefined,
        }),
      ),
      input.energy,
    )

    const ts = now.toISOString()
    // How much the episode matters and how it felt: what rest said, else the
    // subconscious's judgment of the telling. A failed judgment is no judgment,
    // never a failed tick.
    const judgedEpisode =
      rest.journal !== undefined &&
      (rest.importance === undefined || rest.valence === undefined) &&
      ports.subconscious !== undefined
        ? yield* ports.subconscious.judgeEpisode({ text: rest.journal, context: inboxLines }).pipe(
            Effect.catchCause(() => Effect.succeed(undefined)),
          )
        : undefined
    const importance = rest.importance ?? judgedEpisode?.importance
    const valence = rest.valence ?? judgedEpisode?.valence ?? valenceOf(felt, drives)
    const valenceSource: "rest" | "snap" | "heuristic" | undefined =
      rest.journal === undefined
        ? undefined
        : rest.valence !== undefined
          ? "rest"
          : judgedEpisode?.valence !== undefined
            ? "snap"
            : "heuristic"
    const episode =
      rest.journal === undefined
        ? null
        : ports.memory.writeEpisode({
            summary: rest.journal,
            kind: "journal",
            ts,
            // The day is the room's own: the moment counted it in local beats.
            day: moment.day,
            ...(importance === undefined ? {} : { importance }),
            // Every episode carries how it felt: spoken if the model said so,
            // Snap if confident, otherwise measured from what it did to my needs.
            valence,
            ...(input.workKey === undefined ? {} : { workKey: input.workKey }),
          })
    const note =
      rest.note === undefined
        ? null
        : ports.memory.writeNote({ kind: "reflection", subject: SELF_NOTE_SUBJECT, text: rest.note })
    const thread = rest.focus === undefined ? null : persistFocus(ports.memory, rest.focus, rest.journal ?? "")

    // What carries into the next tick. An interruption only holds attention for
    // its tick, so after one I hand back what I had been carrying, not what cut in.
    const focus = nextFocus({
      attended: attention.interruption === null ? attention.focus : attention.carried,
      restFocus: thread,
      goals: ports.memory.openLoops(),
      drives,
      at: now,
    })

    // Persist how I feel now - even on a quiet tick - so the next tick (or the
    // next life) wakes from here instead of re-living old time.
    ports.memory.writeDrives(drives)

    return {
      rest,
      episode,
      note,
      thread,
      focus,
      toolCalls,
      drives,
      effort,
      effortSource,
      ...(tickJudgment?.pace === undefined ? {} : { pace: tickJudgment.pace }),
      attentionSource,
      ...(valenceSource === undefined ? {} : { valenceSource }),
      ...(report.usage === undefined ? {} : { usage: report.usage }),
    }
  })
