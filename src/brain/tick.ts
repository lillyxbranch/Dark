import { Deferred, Duration, Effect } from "effect"
import type { Episode, Note, Thread } from "../memory/memory"
import { identityCard, type DriveLevels, type IdentityCard } from "../self/identity"
import { TickError, type RestInput, type TickPorts } from "./ports"
import { SELF_NOTE_SUBJECT, makeTickTools } from "./tools"
import { assembleWorkingMemory, renderWorkingMemory } from "./working-memory"

export interface TickLimits {
  /** Tool calls one turn may make, rest included. */
  readonly maxToolCalls: number
  /** How long one turn may take before it is interrupted. */
  readonly timeout: Duration.Input
}

export const defaultTickLimits: TickLimits = { maxToolCalls: 10, timeout: "10 minutes" }

export interface TickInput {
  /** Perceived inputs that woke this tick, in order. */
  readonly inbox?: readonly string[]
  /** Extra recall cues besides the inbox. */
  readonly cues?: readonly string[]
  readonly drives?: DriveLevels
  readonly identity?: IdentityCard
  /**
   * What identifies this tick's work. A retried tick keeps its key, so the
   * episode it already wrote is found instead of written a second time.
   */
  readonly workKey?: string
}

/** What one tick leaves behind: its rest, and at most one episode. */
export interface TickOutcome {
  readonly rest: RestInput
  readonly episode: Episode | null
  readonly note: Note | null
  readonly thread: Thread | null
  readonly toolCalls: number
}

/** The waking text: first person, never a task dispatch. */
export const wakePrompt = (): string =>
  ["You wake.", "", "This turn is yours: do what you choose, then rest."].join("\n")

/** Focus is the thread I am attending to: resume the matching loop or open one. */
const persistFocus = (memory: TickPorts["memory"], focus: string, summary: string): Thread => {
  const existing = memory.openLoops().find((thread) => thread.title === focus)
  if (existing !== undefined) {
    return memory.updateThread(existing.id, summary.length > 0 ? { summary } : {}) ?? existing
  }
  return memory.openThread({ title: focus, summary })
}

/**
 * One heartbeat of Vigil's life, run entirely against ports.
 *
 * Working memory is assembled from the mind and the world, one bounded agentic
 * turn is run, and the tick completes only if the turn ended through `rest`.
 * Rest's journal becomes at most one episode; a quiet rest writes none.
 */
export const runTick = (
  input: TickInput,
  ports: TickPorts,
  limits: TickLimits = defaultTickLimits,
): Effect.Effect<TickOutcome, TickError> =>
  Effect.gen(function* () {
    const moment = yield* ports.world.moment()
    const identity = input.identity ?? identityCard
    const working = assembleWorkingMemory({
      identity,
      drives: input.drives ?? identity.drives,
      moment,
      memory: ports.memory,
      inbox: input.inbox ?? [],
      cues: input.cues ?? [],
    })
    const tools = yield* makeTickTools(limits.maxToolCalls)

    yield* ports.model.turn({ context: renderWorkingMemory(working), prompt: wakePrompt(), tools }).pipe(
      Effect.timeout(limits.timeout),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(new TickError({ reason: "timeout", message: "The turn ran past its time limit." })),
      ),
    )

    // A turn aborted mid-flight (over budget) fails the tick even if rest came first.
    if (yield* Deferred.isDone(tools.aborted)) {
      return yield* Effect.fail(yield* Deferred.await(tools.aborted))
    }
    if (!(yield* Deferred.isDone(tools.rest))) {
      return yield* new TickError({ reason: "no-rest", message: "The turn ended without resting." })
    }

    const rest = yield* Deferred.await(tools.rest)
    const ts = (yield* ports.clock.now()).toISOString()
    const episode =
      rest.journal === undefined
        ? null
        : ports.memory.writeEpisode({
            summary: rest.journal,
            kind: "journal",
            ts,
            importance: rest.importance,
            valence: rest.valence,
            ...(input.workKey === undefined ? {} : { workKey: input.workKey }),
          })
    const note =
      rest.note === undefined
        ? null
        : ports.memory.writeNote({ kind: "reflection", subject: SELF_NOTE_SUBJECT, text: rest.note })
    const thread = rest.focus === undefined ? null : persistFocus(ports.memory, rest.focus, rest.journal ?? "")

    return { rest, episode, note, thread, toolCalls: yield* tools.calls }
  })
