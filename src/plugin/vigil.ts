import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Deferred, type Duration, Effect, Ref, Schema, type Scope, Stream } from "effect"
import { join } from "node:path"
import { heartbeat } from "../brain/heartbeat"
import { momentAt } from "../brain/moment"
import { TickError, type Clock, type Model, type ToolExecute, type World } from "../brain/ports"
import { defaultTickLimits, runTick, type TickLimits } from "../brain/tick"
import { REST_TOOL_NAME, restTool } from "../brain/tools"
import type { EventLog } from "../logging/event-log"
import { makeMemory, type Memory } from "../memory/memory"
import { pinVigilModel, SNAP } from "../models/model"
import { sleepModelFrom } from "../sleep/model"
import { bunCron, scheduleSleep, sleepJobs, type Cron } from "../sleep/schedule"
import { bootstrap } from "../self/identity"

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

        const clock: Clock = { now: () => Effect.sync(() => new Date()) }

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

        yield* ctx.tool.transform((editor) => {
          editor.add({
            name: REST_TOOL_NAME,
            description: restTool.description,
            input: RestInputSchema,
            execute: (input, tool) =>
              Effect.gen(function* () {
                const execute = yield* Ref.get(currentTurn)
                if (execute === undefined) {
                  return yield* new Tool.Error({ message: "There is no turn to rest." })
                }
                const outcome = yield* execute({ id: tool.id, name: REST_TOOL_NAME, input }).pipe(
                  Effect.mapError((error) => new Tool.Error({ message: error.message })),
                )
                return { content: outcome.content ?? "You rest." }
              }),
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

        const tick = runTick({}, { model, memory, world, clock }, options.limits ?? defaultTickLimits).pipe(
          Effect.tap((outcome) =>
            Effect.sync(() =>
              log.emit({
                type: "vigil.tick",
                source: "vigil",
                data: {
                  toolCalls: outcome.toolCalls,
                  episode: outcome.episode?.id ?? null,
                  note: outcome.note?.id ?? null,
                  thread: outcome.thread?.id ?? null,
                },
              }),
            ),
          ),
        )

        yield* heartbeat({
          interval: options.interval ?? HEARTBEAT_INTERVAL,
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

        // Sleep: the subconscious on the in-process cron. One-shot model calls
        // with Snap, never a second conversation; each job is idempotent, so a
        // restart only means the next run picks up whatever was missed.
        const sleepModel = sleepModelFrom((prompt) =>
          ctx.experimental.generate
            .text({ prompt, model: SNAP })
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
