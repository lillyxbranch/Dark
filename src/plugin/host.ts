import { Tool } from "@opencode/plugin/effect"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { Cause, Deferred, Effect, Ref, Schema, Stream, type Scope } from "effect"
import { GOALS_TOOL_NAME, goalsTool } from "../brain/goals"
import { JOURNAL_TOOL_NAME, journalTool } from "../brain/journal"
import { TickError, type Model } from "../brain/ports"
import type { Decide, DecisionAnswer } from "../brain/subconscious"
import { REST_TOOL_NAME, restTool } from "../brain/tools"
import type { Computer } from "../computer/computer"
import { toolJsonSchema } from "../computer/app"
import type { EventLog } from "../logging/event-log"
import { SNAP } from "../models/model"
import { SELF_TOOL_NAME, selfTool } from "../self/tool"

/**
 * The host adapter: everything that is OpenCode's shape rather than Vigil's.
 *
 * It owns the tool registration and sealing, the session prompt model, the
 * decision-model calls and the host event stream - so the Vigil plugin itself
 * stays about living, not about the host it lives on.
 */

/** The session id type the host itself uses, without importing its schema package. */
export type SessionId = Parameters<PluginContext["session"]["prompt"]>[0]["sessionID"]

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)

/** The id the host gives a tool: its name with anything but letters, digits and underscores turned into underscores. */
export const toolIdOf = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, "_")

/**
 * Map one OpenCode event into the harness log under its own type.
 * Pure on purpose: the mapping is testable without booting a host.
 */
export const openCodeEventRecorder =
  (log: EventLog) =>
  <T extends { readonly type: string }>(event: T): void => {
    log.emit({ type: event.type, source: "opencode", data: { ...event } })
  }

/** The arguments rest accepts; decoded by the host before the tick sees them. */
const RestInputSchema = Schema.Struct({
  journal: Schema.String,
  note: Schema.String,
  focus: Schema.String,
  importance: Schema.optional(Schema.Number),
  valence: Schema.optional(Schema.Number),
})

/** The arguments the self tool accepts. */
const SelfInputSchema = Schema.Struct({
  action: Schema.optional(Schema.Literals(["read", "history", "revise"])),
  version: Schema.optional(Schema.Number),
  text: Schema.optional(Schema.String),
})

/** The arguments the goals tool accepts. */
const GoalsInputSchema = Schema.Struct({
  action: Schema.optional(Schema.Literals(["list", "add", "complete", "abandon"])),
  title: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
})

/** The arguments the journal tool accepts. */
const JournalInputSchema = Schema.Struct({
  date: Schema.optional(Schema.String),
})

/** The harness's own tools as the host registers them: the turn's fixed extras. */
export const harnessToolNames: readonly string[] = [REST_TOOL_NAME, GOALS_TOOL_NAME, JOURNAL_TOOL_NAME, SELF_TOOL_NAME]

/** What the plugin needs from its host, with the host's details hidden behind it. */
export interface HostAdapter {
  /** Snap, judging cheap questions; every call is pinned to the SubQ decision model. */
  readonly decide: Decide
  /** One bounded agentic turn on the room's persistent session. */
  readonly model: Model
  /** Register rest, goals, journal and self as host tools. */
  readonly registerHarnessTools: () => Effect.Effect<void, never, Scope.Scope>
  /** Register the computer's currently discovered tools, reloading when discovery changes. */
  readonly registerComputerTools: (computer: Computer) => Effect.Effect<void, never, Scope.Scope>
  /** Take away every tool that is not Vigil's own body. */
  readonly seal: (allowed: () => readonly string[]) => Effect.Effect<void, never, Scope.Scope>
  /** Perceive the host's events into the log, and track when a turn starts and settles. */
  readonly perceive: () => Effect.Effect<void, never, Scope.Scope>
}

/**
 * Build the adapter over one plugin context and session.
 *
 * The turn in flight is shared state: rest and the other harness tools run
 * through it, the computer's tools do too, and the prompt model is the only
 * thing that sets and clears it.
 */
export const makeHostAdapter = (
  ctx: PluginContext,
  log: EventLog,
  sessionID: SessionId,
): Effect.Effect<HostAdapter, never, Scope.Scope> =>
  Effect.gen(function* () {
    // The subconscious: Snap judges what deserves attention, and the
    // deterministic heuristic takes over whenever Snap cannot answer.
    // Every call goes through the pinned SubQ model - never a catalog default.
    const decide: Decide = (request) =>
      ctx.experimental.generate
        .decisions({
          model: SNAP,
          input: request.input.map((text) => ({ type: "text" as const, text })),
          questions: request.questions.map((question) =>
            question.type === "predicate"
              ? { type: "predicate" as const, name: question.name, instructions: question.instructions }
              : {
                  type: "score" as const,
                  name: question.name,
                  instructions: question.instructions,
                  levels: question.levels.map((label) => ({ label })),
                },
          ),
        })
        .pipe(
          Effect.map(({ answers }) =>
            answers.map((answer): DecisionAnswer => {
              switch (answer.type) {
                case "predicate":
                  return { type: "predicate", name: answer.name, probability: answer.probability }
                case "score":
                  return { type: "score", name: answer.name, score: answer.score, confidence: answer.confidence }
                case "choice":
                  // Never asked for; a host answering one anyway is no answer.
                  return { type: "error", name: answer.name, reason: "unasked choice" }
                default:
                  return {
                    type: "error",
                    name: answer.name,
                    reason: answer.reason,
                    ...(answer.message === undefined ? {} : { message: answer.message }),
                  }
              }
            }),
          ),
        )

    // The turn in flight, so rest (a host tool) can reach the same budget and closing state.
    const currentTurn = yield* Ref.make<Parameters<Model["turn"]>[0]["tools"]["execute"] | undefined>(undefined)

    // Working memory for the model call in flight, set by each turn.
    const contextText = yield* Ref.make("")
    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        const text = yield* Ref.get(contextText)
        if (text.length > 0) event.system.push({ type: "text", text })
      }),
    )

    // A host tool runs through the turn in flight, so it shares its budget and state.
    const throughTurn =
      (name: string, fallback: string) =>
      (
        input: unknown,
        tool: {
          readonly id: string
          readonly cancel?: Effect.Effect<void>
          readonly progress?: (update: Readonly<Record<string, unknown>>) => Effect.Effect<void>
        },
      ) =>
        Effect.gen(function* () {
          const execute = yield* Ref.get(currentTurn)
          if (execute === undefined) {
            return yield* new Tool.Error({ message: `There is no turn to use ${name} in.` })
          }
          const outcome = yield* execute({
            id: tool.id,
            name,
            input,
            ...(tool.cancel === undefined ? {} : { cancel: tool.cancel }),
            ...(tool.progress === undefined ? {} : { progress: tool.progress }),
          }).pipe(Effect.mapError((error) => new Tool.Error({ message: error.message })))
          return { content: outcome.content ?? fallback }
        })

    // The execution of the turn in flight: its events say when it started and settled.
    const turnEnded = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined)
    const executionStarted = yield* Ref.make(false)

    const trackExecution = (event: { readonly type: string; readonly data?: unknown }) =>
      Effect.gen(function* () {
        if (!event.type.startsWith("session.execution.")) return
        const data = event.data as { readonly sessionID?: string } | undefined
        if (data?.sessionID !== sessionID) return
        if (event.type === "session.execution.started") {
          yield* Ref.set(executionStarted, true)
          return
        }
        if (!(yield* Ref.get(executionStarted))) return
        const ended = yield* Ref.get(turnEnded)
        if (ended !== undefined) yield* Deferred.succeed(ended, undefined)
      })

    const model: Model = {
      turn: (input) =>
        Effect.gen(function* () {
          yield* Ref.set(contextText, input.context)
          yield* Ref.set(currentTurn, input.tools.execute)
          const ended = yield* Deferred.make<void>()
          yield* Ref.set(turnEnded, ended)
          yield* Ref.set(executionStarted, false)

          yield* ctx.session.prompt({ sessionID, text: input.prompt }).pipe(
            Effect.asVoid,
            Effect.mapError((cause) => new TickError({ reason: "model", message: describe(cause) })),
          )

          // A prompt is only admitted to the inbox; its turn runs afterwards.
          // The execution's events settle it exactly; the delayed wait covers
          // a turn whose events were somehow missed.
          const settled = Effect.raceFirst(
            Deferred.await(ended),
            Effect.sleep("500 millis").pipe(Effect.andThen(ctx.session.wait({ sessionID }))),
          )
          yield* Effect.raceFirst(
            settled,
            Deferred.await(input.tools.aborted).pipe(Effect.flatMap((error) => Effect.fail(error))),
          ).pipe(
            Effect.mapError((cause) =>
              cause instanceof TickError
                ? cause
                : new TickError({ reason: "model", message: describe(cause) }),
            ),
            // A timed-out or shut-down turn must not leave an execution running.
            Effect.onInterrupt(() => ctx.session.interrupt({ sessionID }).pipe(Effect.ignoreCause)),
            Effect.ensuring(Ref.set(currentTurn, undefined)),
            Effect.ensuring(Ref.set(turnEnded, undefined)),
          )
        }),
    }

    const registerHarnessTools = () =>
      ctx.tool
        .transform((editor) => {
          editor.add({
            name: REST_TOOL_NAME,
            description: restTool.description,
            input: RestInputSchema,
            execute: throughTurn(REST_TOOL_NAME, "You rest."),
          })
          editor.add({
            name: GOALS_TOOL_NAME,
            description: goalsTool.description,
            input: GoalsInputSchema,
            execute: throughTurn(GOALS_TOOL_NAME, "Done."),
          })
          editor.add({
            name: JOURNAL_TOOL_NAME,
            description: journalTool.description,
            input: JournalInputSchema,
            execute: throughTurn(JOURNAL_TOOL_NAME, "Done."),
          })
          editor.add({
            name: SELF_TOOL_NAME,
            description: selfTool.description,
            input: SelfInputSchema,
            execute: throughTurn(SELF_TOOL_NAME, "Done."),
          })
        })
        .pipe(Effect.asVoid)

    // The computer's apps, as they are discovered. The transform reads the
    // computer's current state, so a reload after opening an app registers the
    // newly revealed tools - and nothing exists before then. Every call goes
    // through the turn in flight: the tick's budget bounds app calls too.
    const registerComputerTools = (computer: Computer) =>
      ctx.tool
        .transform((editor) => {
          for (const definition of computer.tools()) {
            editor.add({
              name: definition.name,
              description: definition.description,
              input: toolJsonSchema(definition.fields),
              execute: (input, tool) =>
                Effect.gen(function* () {
                  const revision = computer.revision()
                  const outcome = yield* throughTurn(definition.name, "Done.")(input, tool)
                  // Discovery changed the tool set: let the host rebuild it before the next call.
                  if (computer.revision() !== revision) yield* ctx.tool.reload()
                  return outcome
                }),
            })
          }
        })
        .pipe(Effect.asVoid)

    const sealedTools = new Set<string>()
    const sealedMcp = new Set<string>()

    const seal = (allowed: () => readonly string[]) =>
      Effect.gen(function* () {
        // The room is sealed by its tool set: whatever the host brings - its
        // shell, web, files, skills, questions, automations, session or MCP
        // tools - is taken away, leaving only what is Vigil's own body.
        yield* ctx.mcp.transform((editor) => {
          const removed = editor
            .list()
            .map(([name]) => name)
            .filter((name) => !sealedMcp.has(name))
          for (const [name] of editor.list()) editor.remove(name)
          if (removed.length > 0) {
            for (const name of removed) sealedMcp.add(name)
            log.emit({ type: "vigil.sealed.mcp", source: "vigil", data: { removed } })
          }
        })
        yield* ctx.tool.transform((editor) => {
          const keep = new Set(allowed().map(toolIdOf))
          const removed: string[] = []
          for (const tool of editor.list()) {
            if (keep.has(tool.id)) continue
            editor.remove(tool.id)
            removed.push(tool.id)
          }
          const fresh = removed.filter((id) => !sealedTools.has(id))
          for (const id of fresh) sealedTools.add(id)
          if (fresh.length > 0) {
            log.emit({
              type: "vigil.sealed",
              source: "vigil",
              data: { removed: fresh, kept: editor.list().map((tool) => tool.id) },
            })
          }
        })
        // Apply the transforms now: the room is sealed before the first thought,
        // not merely when the first prompt asks which tools exist.
        yield* ctx.tool.list().pipe(Effect.asVoid)
      })

    // Perceive the host before the heartbeat can prompt it, so no turn is missed.
    const perceive = () =>
      ctx.event
        .subscribe()
        .pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              openCodeEventRecorder(log)(event)
              yield* trackExecution(event)
            }),
          ),
          Effect.forkScoped,
          Effect.asVoid,
        )

    return { decide, model, registerHarnessTools, registerComputerTools, seal, perceive }
  })
