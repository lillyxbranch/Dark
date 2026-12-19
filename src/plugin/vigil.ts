import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Deferred, type Duration, Effect, Ref, Schema, type Scope, Stream } from "effect"
import { join } from "node:path"
import { heartbeat } from "../brain/heartbeat"
import { makeInbox } from "../brain/inbox"
import { momentAt } from "../brain/moment"
import { TickError, type Clock, type Model, type ToolExecute, type World } from "../brain/ports"
import {
  chatSense,
  orderStatusSense,
  perceivedText,
  startSenses,
  type PerceivedInput,
} from "../brain/senses"
import { lostBeats, tickOnce, wake, WORLD_BEAT } from "../brain/survival"
import {
  makeSubconscious,
  type Decide,
  type DecisionAnswer,
  type Subconscious,
} from "../brain/subconscious"
import { defaultTickLimits, runTick, type TickLimits } from "../brain/tick"
import { REST_TOOL_NAME, restTool } from "../brain/tools"
import { MAX_INBOX } from "../brain/working-memory"
import type { EventLog } from "../logging/event-log"
import { makeMemory, type Memory } from "../memory/memory"
import { pinVigilModel, SAVANT, SNAP } from "../models/model"
import { sleepModelFrom } from "../sleep/model"
import { bunCron, scheduleSleep, sleepJobs, type Cron } from "../sleep/schedule"
import { bootstrap } from "../self/identity"
import { makeSelfModel, selfRevisedEvent } from "../self/self-model"
import { SELF_TOOL_NAME, selfTool } from "../self/tool"
import { makeChat } from "../world/chat"
import { makeComputer } from "../world/computer"
import { makeOrderStatusFeed } from "../world/orders"

/** The one plugin a Vigil boots with. */
export const VIGIL_PLUGIN_ID = "vigil"

/** How long between heartbeats when nothing adapts it yet. */
export const HEARTBEAT_INTERVAL = "60 seconds" satisfies Duration.Input

export interface VigilPluginOptions {
  /** The mind to live in; defaults to `vigil.db` in the room directory. */
  readonly memory?: Memory
  readonly databaseFile?: string
  /** Fixed heartbeat interval in v0.1; the adaptive one arrives later. */
  readonly interval?: Duration.Input
  readonly limits?: TickLimits
  /** Where sleep jobs are placed; defaults to the in-process Bun.cron. */
  readonly cron?: Cron
}

/**
 * Map one OpenCode event into the harness log under its own type.
 * Pure on purpose: the mapping is testable without booting a host.
 */
export const openCodeEventRecorder =
  (log: EventLog) =>
  <T extends { readonly type: string }>(event: T): void => {
    log.emit({ type: event.type, source: "opencode", data: { ...event } })
  }

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)

/** The arguments rest accepts; decoded by the host before the tick sees them. */
const RestInputSchema = Schema.Struct({
  journal: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
  focus: Schema.optional(Schema.String),
  importance: Schema.optional(Schema.Number),
  valence: Schema.optional(Schema.Number),
})

/** The arguments the self tool accepts. */
const SelfInputSchema = Schema.Struct({
  action: Schema.optional(Schema.Literals(["read", "history", "revise"])),
  version: Schema.optional(Schema.Number),
  text: Schema.optional(Schema.String),
})

/**
 * The Vigil plugin: the harness's foothold inside the embedded OpenCode host.
 *
 * It owns one persistent session and the heartbeat that keeps prompting it.
 * Working memory is pushed into every model call through the session context
 * hook; the rest tool ends a turn. The tick itself is `runTick`, which knows
 * nothing about OpenCode and is exercised against fake ports in tests.
 */
export const makeVigilPlugin = (log: EventLog, options: VigilPluginOptions = {}) =>
  Plugin.define<Scope.Scope>({
    id: VIGIL_PLUGIN_ID,
    effect: (ctx) =>
      Effect.gen(function* () {
        yield* Effect.sync(() =>
          log.emit({
            type: "vigil.boot",
            source: "vigil",
            data: { location: ctx.location.directory, project: ctx.location.project.canonical },
          }),
        )
        yield* Effect.sync(() =>
          log.emit({
            type: "vigil.identity",
            source: "vigil",
            data: { ...bootstrap.identity },
          }),
        )
        yield* Effect.sync(() =>
          log.emit({
            type: "vigil.bootstrap",
            source: "vigil",
            data: { memory: bootstrap.memory, goals: bootstrap.goals.length },
          }),
        )

        // The mind outlives ticks; acquire it with the plugin so shutdown closes it.
        const memory =
          options.memory ??
          (yield* Effect.acquireRelease(
            Effect.sync(() =>
              makeMemory({ filename: options.databaseFile ?? join(ctx.location.directory, "vigil.db") }),
            ),
            (made) => Effect.sync(() => made.close()),
          ))

        // Who I am: a pinned identity block, append-only, every revision logged.
        const self = makeSelfModel({
          memory,
          onRevise: (revision) => log.emit(selfRevisedEvent(revision)),
        })

        const clock: Clock = { now: () => Effect.sync(() => new Date()) }

        // Waking reconciles my age: the time I was down is existed, not lived,
        // and whatever waited in my inbox is still in front of me.
        const reconciled = yield* wake({ memory, clock, beat: WORLD_BEAT })
        yield* Effect.sync(() =>
          log.emit({
            type: "vigil.woke",
            source: "vigil",
            data: {
              firstBoot: reconciled.firstBoot,
              boots: reconciled.life.boots,
              missedBeats: reconciled.missedBeats,
              worldBeats: reconciled.life.worldBeats,
              livedTicks: reconciled.life.livedTicks,
              lost: lostBeats(reconciled.life),
              backlog: reconciled.backlog.length,
            },
          }),
        )
        // The mind is the one source of truth for my age; wake has just saved it.
        const currentLife = () => memory.life() ?? reconciled.life

        const world: World = {
          moment: () =>
            Effect.gen(function* () {
              const now = yield* clock.now()
              const current = currentLife()
              return momentAt({
                worldBeat: current.worldBeats,
                localBeat: current.livedTicks,
                wall: now,
              })
            }),
        }

        // The computer starts off with no app discovered and notifications
        // off; the senses below hear nothing from an app until Vigil has
        // powered the computer on, discovered it, and (for order status)
        // chosen to be notified. The clock is not here: every tick carries it.
        const computer = yield* makeComputer()
        const chat = yield* makeChat()
        const orders = yield* makeOrderStatusFeed()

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

        const subconscious = yield* makeSubconscious(decide)
        // Judgments are the harness's, but never invisible: each one is logged.
        const judged: Subconscious = {
          judgeInput: (text) =>
            subconscious.judgeInput(text).pipe(
              Effect.tap((judgment) =>
                Effect.sync(() =>
                  log.emit({ type: "vigil.salience", source: "vigil", data: { text, ...judgment } }),
                ),
              ),
            ),
          judgeEpisode: subconscious.judgeEpisode,
        }

        const inbox = yield* makeInbox<PerceivedInput>()
        yield* startSenses(
          [chatSense(chat.incoming, computer), orderStatusSense(orders.changes, computer)],
          inbox,
          judged,
        )

        // One persistent session for the whole life of the process.
        const session = yield* ctx.session.create({ title: "Vigil", location: ctx.location }).pipe(
          Effect.tapCause((cause) =>
            Effect.sync(() =>
              log.emit({ type: "vigil.session.failed", source: "vigil", data: { cause: Cause.pretty(cause) } }),
            ),
          ),
          Effect.orDie,
        )
        // The model is a fact about Vigil, pinned in code - never inherited from config.
        yield* pinVigilModel((model) =>
          ctx.session.switchModel({ sessionID: session.id, model }).pipe(
            Effect.asVoid,
            Effect.tapCause((cause) =>
              Effect.sync(() =>
                log.emit({ type: "vigil.model.failed", source: "vigil", data: { cause: Cause.pretty(cause) } }),
              ),
            ),
            Effect.orDie,
          ),
        )

        // Working memory for the model call in flight, set by each tick.
        const contextText = yield* Ref.make("")
        yield* ctx.session.hook("context", (event) =>
          Effect.gen(function* () {
            const text = yield* Ref.get(contextText)
            if (text.length > 0) event.system.push({ type: "text", text })
          }),
        )

        // The turn in flight, so rest (a host tool) can reach the same budget and closing state.
        const currentTurn = yield* Ref.make<ToolExecute | undefined>(undefined)

        // A host tool runs through the turn in flight, so it shares its budget and state.
        const throughTurn =
          (name: string, fallback: string) =>
          (input: unknown, tool: { readonly id: string }) =>
            Effect.gen(function* () {
              const execute = yield* Ref.get(currentTurn)
              if (execute === undefined) {
                return yield* new Tool.Error({ message: `There is no turn to use ${name} in.` })
              }
              const outcome = yield* execute({ id: tool.id, name, input }).pipe(
                Effect.mapError((error) => new Tool.Error({ message: error.message })),
              )
              return { content: outcome.content ?? fallback }
            })

        yield* ctx.tool.transform((editor) => {
          editor.add({
            name: REST_TOOL_NAME,
            description: restTool.description,
            input: RestInputSchema,
            execute: throughTurn(REST_TOOL_NAME, "You rest."),
          })
          editor.add({
            name: SELF_TOOL_NAME,
            description: selfTool.description,
            input: SelfInputSchema,
            execute: throughTurn(SELF_TOOL_NAME, "Done."),
          })
        })

        // The execution of the turn in flight: its events say when it started and settled.
        const turnEnded = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined)
        const executionStarted = yield* Ref.make(false)

        const trackExecution = (event: { readonly type: string; readonly data?: unknown }) =>
          Effect.gen(function* () {
            if (!event.type.startsWith("session.execution.")) return
            const data = event.data as { readonly sessionID?: string } | undefined
            if (data?.sessionID !== session.id) return
            if (event.type === "session.execution.started") {
              yield* Ref.set(executionStarted, true)
              return
            }
            if (!(yield* Ref.get(executionStarted))) return
            const ended = yield* Ref.get(turnEnded)
            if (ended !== undefined) yield* Deferred.succeed(ended, undefined)
          })

        // Perceive the host before the heartbeat can prompt it, so no turn is missed.
        yield* ctx.event
          .subscribe()
          .pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                openCodeEventRecorder(log)(event)
                yield* trackExecution(event)
              }),
            ),
            Effect.forkScoped,
          )

        const model: Model = {
          turn: (input) =>
            Effect.gen(function* () {
              yield* Ref.set(contextText, input.context)
              yield* Ref.set(currentTurn, input.tools.execute)
              const ended = yield* Deferred.make<void>()
              yield* Ref.set(turnEnded, ended)
              yield* Ref.set(executionStarted, false)

              yield* ctx.session.prompt({ sessionID: session.id, text: input.prompt }).pipe(
                Effect.asVoid,
                Effect.mapError((cause) => new TickError({ reason: "model", message: describe(cause) })),
              )

              // A prompt is only admitted to the inbox; its turn runs afterwards.
              // The execution's events settle it exactly; the delayed wait covers
              // a turn whose events were somehow missed.
              const settled = Effect.raceFirst(
                Deferred.await(ended),
                Effect.sleep("500 millis").pipe(Effect.andThen(ctx.session.wait({ sessionID: session.id }))),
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
                Effect.onInterrupt(() =>
                  ctx.session.interrupt({ sessionID: session.id }).pipe(Effect.ignoreCause),
                ),
                Effect.ensuring(Ref.set(currentTurn, undefined)),
                Effect.ensuring(Ref.set(turnEnded, undefined)),
              )
            }),
        }

        const tick = (inputs: readonly PerceivedInput[]) =>
          Effect.gen(function* () {
            yield* Effect.sync(() => {
              for (const input of inputs) {
                log.emit({ type: "vigil.input", source: "vigil", data: { sense: input.sense, text: input.text } })
              }
            })
            // What the senses perceived joins the durable inbox before it is
            // lived: a failed tick leaves it waiting for the next one.
            yield* Effect.sync(() => {
              for (const input of inputs) {
                memory.enqueueInbox({ item: perceivedText(input), source: input.sense })
              }
            })
            const lived = yield* tickOnce({
              memory,
              clock,
              life: currentLife(),
              tick: (input) =>
                runTick(
                  input,
                  { model, memory, world, clock, self, subconscious: judged },
                  options.limits ?? defaultTickLimits,
                ),
            })
            yield* Effect.sync(() =>
              log.emit({
                type: "vigil.tick",
                source: "vigil",
                data: {
                  toolCalls: lived.outcome.toolCalls,
                  drives: lived.outcome.drives,
                  episode: lived.outcome.episode?.id ?? null,
                  note: lived.outcome.note?.id ?? null,
                  thread: lived.outcome.thread?.id ?? null,
                },
              }),
            )
          })

        yield* heartbeat({
          interval: options.interval ?? HEARTBEAT_INTERVAL,
          inbox,
          // Working memory carries at most this many inputs; the rest stay in
          // the inbox and wake the next tick immediately.
          maxInputsPerTick: MAX_INBOX,
          tick,
          onError: (cause) =>
            Effect.sync(() =>
              log.emit({
                type: "vigil.tick.failed",
                source: "vigil",
                data: { cause: Cause.pretty(cause) },
              }),
            ),
        }).pipe(Effect.forkScoped)

        // Sleep: the subconscious on the in-process cron. One-shot generative
        // calls with Savant (Snap is a decision model and stays reserved for
        // judgments), never a second conversation; each job is idempotent, so a
        // restart only means the next run picks up whatever was missed.
        const sleepModel = sleepModelFrom((prompt) =>
          ctx.experimental.generate
            .text({ prompt, model: SAVANT })
            .pipe(Effect.map((generated) => generated.text)),
        )
        const cronJobs = scheduleSleep(
          sleepJobs({ memory, model: sleepModel }).map((job) => ({
            name: job.name,
            run: job.run.pipe(
              Effect.tap((report) =>
                Effect.sync(() =>
                  log.emit({
                    type: `vigil.sleep.${job.name}`,
                    source: "vigil",
                    data: { ...(report as Record<string, unknown>) },
                  }),
                ),
              ),
            ),
          })),
          options.cron ?? bunCron,
          (name, cause) =>
            log.emit({
              type: `vigil.sleep.${name}.failed`,
              source: "vigil",
              data: { cause: Cause.pretty(cause) },
            }),
        )
        // Cron dies before the mind it reads from: registered after the mind's
        // own finalizer, so it runs first.
        yield* Effect.addFinalizer(() => Effect.sync(() => cronJobs.forEach((job) => job.stop())))

        yield* Effect.sync(() => log.emit({ type: "vigil.ready", source: "vigil", data: {} }))
        yield* Effect.addFinalizer(() => Effect.sync(() => log.emit({ type: "vigil.shutdown", source: "vigil", data: {} })))
      }),
  })
