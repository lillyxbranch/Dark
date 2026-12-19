import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Clock, Deferred, Effect, Queue, Ref, Schema, type Scope, Stream } from "effect"
import { join } from "node:path"
import {
  type Breath,
  type BreathConfig,
  decodeBreath,
  defaultBreathConfig,
  encodeBreath,
  energyNeedOf,
  energyOf,
  restoreBreath,
} from "../brain/breathing"
import { dayOf, heartbeat, type Wake } from "../brain/heartbeat"
import { momentAt } from "../brain/moment"
import { TickError, type Clock as WorldClock, type Model, type ToolExecute, type World } from "../brain/ports"
import { defaultTickLimits, runTick, type TickLimits } from "../brain/tick"
import { REST_TOOL_NAME, restTool } from "../brain/tools"
import type { EventLog } from "../logging/event-log"
import { makeMemory, type Memory } from "../memory/memory"
import { pinVigilModel } from "../models/model"
import { bootstrap } from "../self/identity"
import { makeSelfModel, selfRevisedEvent } from "../self/self-model"
import { SELF_TOOL_NAME, selfTool } from "../self/tool"

/** The one plugin a Vigil boots with. */
export const VIGIL_PLUGIN_ID = "vigil"

/** How many inputs may wait in front of a tick: the inbox is bounded. */
export const INBOX_CAPACITY = 256

/** Where the breath is kept in the mind, so a restart resumes the rhythm. */
export const BREATH_STATE_KEY = "breath"

export interface VigilPluginOptions {
  /** The mind to live in; defaults to `vigil.db` in the room directory. */
  readonly memory?: Memory
  readonly databaseFile?: string
  /** The rhythm's shape; defaults to the adaptive heartbeat's own. */
  readonly breath?: Partial<BreathConfig>
  /** The inbox senses push into; defaults to a bounded queue owned by the plugin. */
  readonly inbox?: Queue.Queue<string>
  readonly limits?: TickLimits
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

        const clock: WorldClock = { now: () => Effect.sync(() => new Date()) }

        // One room, one local clock: every tick advances it by one beat.
        const beats = yield* Ref.make(0)
        const world: World = {
          moment: () =>
            Effect.gen(function* () {
              const beat = yield* Ref.updateAndGet(beats, (count) => count + 1)
              const now = yield* clock.now()
              return momentAt({ worldBeat: beat, localBeat: beat, wall: now })
            }),
        }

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

        // The rhythm of this life: restored from the mind so a restart resumes
        // breathing where it stopped, and saved again after every change.
        const breathConfig: BreathConfig = { ...defaultBreathConfig, ...options.breath }
        const breath = yield* Ref.make(
          restoreBreath(
            decodeBreath(memory.readState(BREATH_STATE_KEY)),
            dayOf(yield* clock.now()),
            breathConfig,
          ),
        )
        // Senses push in here; the heartbeat drains it into the next tick.
        const inbox = options.inbox ?? (yield* Queue.bounded<string>(INBOX_CAPACITY))

        const tick = (wake: Wake) =>
          Effect.gen(function* () {
            const energy = energyNeedOf(yield* Ref.get(breath), breathConfig)
            const outcome = yield* runTick(
              { inbox: wake.input, energy },
              { model, memory, world, clock, self },
              options.limits ?? defaultTickLimits,
            )
            yield* Effect.sync(() =>
              log.emit({
                type: "vigil.tick",
                source: "vigil",
                data: {
                  waitedMs: wake.waitedMs,
                  input: wake.input.length,
                  energy,
                  toolCalls: outcome.toolCalls,
                  drives: outcome.drives,
                  episode: outcome.episode?.id ?? null,
                  note: outcome.note?.id ?? null,
                  thread: outcome.thread?.id ?? null,
                },
              }),
            )
          })

        yield* heartbeat({
          breath,
          inbox,
          config: breathConfig,
          day: Effect.map(clock.now(), dayOf),
          tick,
          onError: (cause) =>
            Effect.sync(() =>
              log.emit({
                type: "vigil.tick.failed",
                source: "vigil",
                data: { cause: Cause.pretty(cause) },
              }),
            ),
          onBreath: (next: Breath) =>
            Effect.sync(() => {
              memory.writeState(BREATH_STATE_KEY, encodeBreath(next))
              log.emit({
                type: "vigil.breath",
                source: "vigil",
                data: { ...next, energy: energyOf(next, breathConfig) },
              })
            }),
        }).pipe(Effect.forkScoped)

        yield* Effect.sync(() => log.emit({ type: "vigil.ready", source: "vigil", data: {} }))
        yield* Effect.addFinalizer(() => Effect.sync(() => log.emit({ type: "vigil.shutdown", source: "vigil", data: {} })))
      }),
  })
