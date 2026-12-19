import { Plugin, Tool } from "@opencode/plugin/effect"
import { Cause, Deferred, type Duration, Effect, Exit, Queue, Ref, Schema, Scope, Stream } from "effect"
import { basename, join } from "node:path"
import {
  arrive,
  type Breath,
  type BreathConfig,
  decodeBreath,
  defaultBreathConfig,
  encodeBreath,
  energyNeedOf,
  energyOf,
  restoreBreath,
} from "../brain/breathing"
import { GOALS_TOOL_NAME, goalsTool } from "../brain/goals"
import { heartbeat } from "../brain/heartbeat"
import { makeInbox } from "../brain/inbox"
import { localDayName, momentAt } from "../brain/moment"
import { TickError, type Clock, type Model, type ToolExecute, type World } from "../brain/ports"
import {
  chatSense,
  orderStatusSense,
  perceivedText,
  startSenses,
  type PerceivedInput,
  type Sense,
} from "../brain/senses"
import { lostBeats, tickOnce, wake, WORLD_BEAT } from "../brain/survival"
import {
  makeSubconscious,
  type Decide,
  type DecisionAnswer,
  type Subconscious,
} from "../brain/subconscious"
import { defaultTickLimits, runTick, type TickLimits } from "../brain/tick"
import { MAX_INBOX } from "../brain/working-memory"
import { REST_TOOL_NAME, restTool } from "../brain/tools"
import { toolJsonSchema, type WorldTime } from "../computer/app"
import { fileAmazonWorld, makeAmazonApp } from "../computer/apps/amazon"
import { makeCalculatorApp } from "../computer/apps/calculator"
import { makeChatApp } from "../computer/apps/chat"
import { inMemoryNotes, makeNotesApp } from "../computer/apps/notes"
import { makeComputer, type Computer } from "../computer/computer"
import { defaultLimitRules, makeLimits, storedLimitCounters } from "../computer/limits"
import {
  filePartSource,
  makePartLoader,
  storedParts,
  type LoadedPart,
  type PromptSectionPart,
} from "../computer/parts"
import type { EventLog } from "../logging/event-log"
import { makeMemory, type Memory, type Thread } from "../memory/memory"
import { localEmbedding } from "../memory/embedding"
import { pinVigilModel, SAVANT, SNAP } from "../models/model"
import { sleepModelFrom } from "../sleep/model"
import { bunCron, scheduleSleep, sleepJobs, type Cron } from "../sleep/schedule"
import { bootstrap } from "../self/identity"
import { makeSelfModel, selfRevisedEvent } from "../self/self-model"
import { SELF_TOOL_NAME, selfTool } from "../self/tool"
import { makeLoopbackBus } from "../world/chat"
import { makeOrderStatusFeed, watchOrderStatus } from "../world/orders"

/** The one plugin a Vigil boots with. */
export const VIGIL_PLUGIN_ID = "vigil"

/** The wait between beats when no breath adapts it. */
export const HEARTBEAT_INTERVAL = "60 seconds" satisfies Duration.Input

/** Where the breath is kept in the mind, so a restart resumes the rhythm. */
export const BREATH_STATE_KEY = "breath"

export interface VigilPluginOptions {
  /** The mind to live in; defaults to `vigil.db` in the room directory. */
  readonly memory?: Memory
  readonly databaseFile?: string
  /** The rhythm's shape; defaults to the adaptive heartbeat's own. */
  readonly breath?: Partial<BreathConfig>
  readonly limits?: TickLimits
  /** Where sleep jobs are placed; defaults to the in-process Bun.cron. */
  readonly cron?: Cron
  /** This room's id and name in the world; defaults to the directory's name. */
  readonly roomId?: string
  /** Where the world volume lives; defaults to `world/` in the room directory. */
  readonly worldDir?: string
  /** Operator notes left for this run, queued in the durable inbox. */
  readonly notes?: readonly string[]
  /** The text embedder for vector recall; defaults to the deterministic local one. */
  readonly embed?: (text: string) => readonly number[]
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

/**
 * Queue the operator's notes as durable inputs. A note is not a conversation:
 * it waits in the inbox like anything else perceived, and a tick may read it,
 * act on it or ignore it.
 */
export const enqueueOperatorNotes = (
  memory: Pick<Memory, "enqueueInbox">,
  notes: readonly string[] = [],
): number => {
  for (const note of notes) memory.enqueueInbox({ item: note, source: "operator" })
  return notes.length
}

const describe = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause)

/**
 * The id the host gives a tool: its name with anything but letters, digits and
 * underscores turned into underscores (`computer.power` becomes `computer_power`).
 */
export const toolIdOf = (name: string): string => name.replace(/[^A-Za-z0-9_]/g, "_")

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

/** The arguments the goals tool accepts. */
const GoalsInputSchema = Schema.Struct({
  action: Schema.optional(Schema.Literals(["list", "add", "complete", "abandon"])),
  title: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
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
            data: {
              location: ctx.location.directory,
              project: ctx.location.project.canonical,
              ...(options.roomId === undefined ? {} : { room: options.roomId }),
            },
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
              makeMemory({
                filename: options.databaseFile ?? join(ctx.location.directory, "vigil.db"),
                // Vector recall always runs in the room: the local embedder is
                // deterministic and offline, and a caller may still inject one.
                embed: options.embed ?? localEmbedding,
              }),
            ),
            (made) => Effect.sync(() => made.close()),
          ))

        // An operator leaves notes without becoming a conversation partner:
        // each is an input in the durable inbox, lived (or ignored) by a tick.
        yield* Effect.sync(() => {
          enqueueOperatorNotes(memory, options.notes ?? [])
        })

        // Who I am: a pinned identity block, append-only, every revision logged.
        const self = makeSelfModel({
          memory,
          onRevise: (revision) => log.emit(selfRevisedEvent(revision)),
        })

        const clock: Clock = { now: () => Effect.sync(() => new Date()) }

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

        // The computer is the whole external world: the room's only hands.
        const roomId = options.roomId ?? basename(ctx.location.directory)
        const worldDir = options.worldDir ?? join(ctx.location.directory, "world")
        // Counters are the room's physics and live in its database: a restart
        // must not refund today's orders or cooldowns.
        const appLimits = makeLimits(defaultLimitRules, storedLimitCounters(memory))
        // The bus is both halves of the chat: the app speaks on it, the chat
        // sense hears it. v0.1 loops back inside this room; another transport
        // (a shared chat server) swaps in here without touching either half.
        const bus = yield* makeLoopbackBus()
        // The body's records outlive the process; parts attach through the loader.
        const parts = storedParts(memory)
        const notes = inMemoryNotes()
        const amazonWorld = fileAmazonWorld({
          ordersDir: join(worldDir, "orders", roomId),
          inventoryDir: join(worldDir, "inventory", roomId),
        })

        // The order-status feed: the builder writes status files, the watcher
        // publishes their changes, and the order-status sense decides whether
        // I want to hear them (notifications are off by default).
        const orderFeed = yield* makeOrderStatusFeed()
        yield* watchOrderStatus({
          source: { listOrders: () => amazonWorld.listOrders() },
          feed: orderFeed,
        }).pipe(Effect.forkScoped)

        // What the room hears, and where what it hears waits.
        const inbox = yield* makeInbox<PerceivedInput>()

        // Parts are modules from inventory: loaded only through the allowlist
        // and shape checks, attached to the body they say they extend.
        const partSections = yield* Ref.make<readonly PromptSectionPart[]>([])
        const partScope = yield* Scope.make("sequential")
        yield* Effect.addFinalizer(() => Scope.close(partScope, Exit.void))
        const partScopes = new Map<string, Scope.Closeable>()
        let computer: Computer | undefined

        const registerPart = (loaded: LoadedPart): Effect.Effect<void> =>
          Effect.gen(function* () {
            const part = loaded.part
            log.emit({
              type: "vigil.part",
              source: "vigil",
              data: { part: loaded.record.partId, kind: part.kind, active: true },
            })
            if (part.kind === "actuator") {
              computer?.attach({ name: part.name, summary: `a part of me: ${part.name}`, tools: part.tools })
              return
            }
            if (part.kind === "prompt-section") {
              yield* Ref.update(partSections, (sections) =>
                [...sections.filter((section) => section.key !== part.key), part].sort((a, b) => a.order - b.order),
              )
              return
            }
            // A sense runs in its own scope, so detaching it really stops it.
            const child = yield* Scope.fork(partScope)
            partScopes.set(loaded.record.partId, child)
            const heard = yield* Queue.unbounded<string>()
            const sense: Sense = {
              name: part.name,
              inputs: Stream.fromQueue(heard).pipe(Stream.map((text) => ({ sense: part.name, text }))),
            }
            yield* Scope.provide(child)(
              Effect.all(
                [
                  part.start((text) => Queue.offer(heard, text).pipe(Effect.asVoid)).pipe(Effect.forkScoped),
                  startSenses([sense], inbox, judged),
                ],
                { discard: true },
              ),
            )
          })

        const unregisterPart = (loaded: LoadedPart): Effect.Effect<void> =>
          Effect.gen(function* () {
            const part = loaded.part
            log.emit({
              type: "vigil.part",
              source: "vigil",
              data: { part: loaded.record.partId, kind: part.kind, active: false },
            })
            if (part.kind === "actuator") computer?.detach(part.name)
            if (part.kind === "prompt-section") {
              yield* Ref.update(partSections, (sections) => sections.filter((section) => section.key !== part.key))
            }
            if (part.kind === "sense") {
              const child = partScopes.get(loaded.record.partId)
              if (child !== undefined) {
                partScopes.delete(loaded.record.partId)
                yield* Scope.close(child, Exit.void)
              }
            }
          })

        const loader = makePartLoader({
          source: filePartSource(join(worldDir, "inventory", roomId)),
          registry: parts,
          onError: (partId, message) =>
            log.emit({ type: "vigil.part.failed", source: "vigil", data: { part: partId, message } }),
          hooks: {
            load: (loaded) => Effect.suspend(() => registerPart(loaded)),
            unload: (loaded) => Effect.suspend(() => unregisterPart(loaded)),
          },
        })

        computer = makeComputer({
          apps: [
            makeCalculatorApp(),
            makeNotesApp({ store: notes }),
            makeChatApp({ bus, from: "Vigil", limits: appLimits }),
            makeAmazonApp({ world: amazonWorld, room: roomId, parts: loader, limits: appLimits }),
          ],
          onCall: (record) =>
            log.emit({ type: "computer.call", source: "vigil", data: { ...record } }),
        })
        const machine: Computer = computer

        // Chat and order status are heard only through a working computer, and
        // every live input is judged before it may interrupt me.
        yield* startSenses(
          [
            chatSense(bus.incoming, {
              appAvailable: (app) =>
                Effect.sync(() => machine.power() && machine.discovered().includes(app)),
              notificationsEnabled: () => Effect.sync(() => machine.notifications()),
            }),
            orderStatusSense(orderFeed.changes, {
              appAvailable: (app) =>
                Effect.sync(() => machine.power() && machine.discovered().includes(app)),
              notificationsEnabled: () => Effect.sync(() => machine.notifications()),
            }),
          ],
          inbox,
          judged,
        )

        // What the mind already wore is put back on before the first beat.
        yield* loader.restore()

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

        // The room's day is counted in beats lived, never read off the wall.
        const localDay = (): string => localDayName(currentLife().bornAt, currentLife().livedTicks)

        // Where this beat stands, for the computer's quotas and cooldowns.
        const currentAt = yield* Ref.make<WorldTime>({
          beat: currentLife().livedTicks,
          worldBeat: currentLife().worldBeats,
          day: localDay(),
          wall: (yield* clock.now()).toISOString(),
        })

        // What I was in the middle of: attention carries the focus from tick to
        // tick, and a restart resumes the freshest open loop instead of amnesia.
        const focus = yield* Ref.make<Thread | null>(memory.openLoops()[0] ?? null)

        // The rhythm of this life: restored from the mind so a restart resumes
        // breathing where it stopped, and saved again after every change. A
        // backlog in front of me starts the rhythm at its floor - input is here.
        const breathConfig: BreathConfig = { ...defaultBreathConfig, ...options.breath }
        const remembered = restoreBreath(
          decodeBreath(memory.readState(BREATH_STATE_KEY)),
          localDay(),
          breathConfig,
        )
        const breath = yield* Ref.make(
          reconciled.backlog.length > 0 ? arrive(remembered, breathConfig) : remembered,
        )

        const world: World = {
          computer: machine,
          moment: () =>
            Effect.gen(function* () {
              const now = yield* clock.now()
              const current = currentLife()
              const moment = momentAt({
                worldBeat: current.worldBeats,
                localBeat: current.livedTicks,
                wall: now,
                bornAt: new Date(current.bornAt),
              })
              yield* Ref.set(currentAt, {
                beat: moment.localBeat,
                worldBeat: moment.worldBeat,
                day: moment.day,
                wall: moment.wall,
              })
              return moment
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

        yield* ctx.tool.transform((editor) => {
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
            name: SELF_TOOL_NAME,
            description: selfTool.description,
            input: SelfInputSchema,
            execute: throughTurn(SELF_TOOL_NAME, "Done."),
          })
        })

        // The computer's apps, as they are discovered. The transform reads the
        // computer's current state, so a reload after powering on registers the
        // newly revealed tools - and nothing exists before then. Every call goes
        // through the turn in flight: the tick's budget bounds app calls too.
        yield* ctx.tool.transform((editor) => {
          for (const definition of machine.tools()) {
            editor.add({
              name: definition.name,
              description: definition.description,
              input: toolJsonSchema(definition.fields),
              execute: (input, tool) =>
                Effect.gen(function* () {
                  const revision = machine.revision()
                  const outcome = yield* throughTurn(definition.name, "Done.")(input, tool)
                  // Discovery changed the tool set: let the host rebuild it before the next call.
                  if (machine.revision() !== revision) yield* ctx.tool.reload()
                  return outcome
                }),
            })
          }
        })

        // The room is sealed by its tool set: whatever the host brings - its
        // shell, web, files, skills, questions, automations, session or MCP
        // tools - is taken away, leaving only what is Vigil's own body.
        const sealedTools = new Set<string>()
        const sealedMcp = new Set<string>()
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
          const allowed = new Set(
            [REST_TOOL_NAME, GOALS_TOOL_NAME, SELF_TOOL_NAME, ...machine.tools().map((tool) => tool.name)].map(
              toolIdOf,
            ),
          )
          const removed: string[] = []
          for (const tool of editor.list()) {
            if (allowed.has(tool.id)) continue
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
              for (const input of inputs) memory.enqueueInbox({ item: perceivedText(input), source: input.sense })
            })
            const lived = yield* tickOnce({
              memory,
              clock,
              life: currentLife(),
              tick: (input) =>
                Effect.gen(function* () {
                  const current = yield* Ref.get(focus)
                  const sections = yield* Ref.get(partSections)
                  const outcome = yield* runTick(
                    { ...input, focus: current, sections },
                    { model, memory, world, clock, self, subconscious: judged },
                    options.limits ?? defaultTickLimits,
                  )
                  // Input in front of me keeps me quick: the rhythm drops to its floor.
                  if ((input.inbox?.length ?? 0) > 0) {
                    yield* Ref.update(breath, (before) => arrive(before, breathConfig))
                  }
                  return outcome
                }),
            })
            yield* Ref.set(focus, lived.outcome.focus)
            // What could not fit in this tick still waits in the durable inbox:
            // keep the next beat at the floor so it is lived soon, not after a
            // long idle breath.
            if (memory.pendingInbox(1).length > 0) {
              yield* Ref.update(breath, (before) => arrive(before, breathConfig))
            }
            const energy = energyNeedOf(yield* Ref.get(breath), breathConfig)
            yield* Effect.sync(() =>
              log.emit({
                type: "vigil.tick",
                source: "vigil",
                data: {
                  energy,
                  toolCalls: lived.outcome.toolCalls,
                  drives: lived.outcome.drives,
                  episode: lived.outcome.episode?.id ?? null,
                  note: lived.outcome.note?.id ?? null,
                  thread: lived.outcome.thread?.id ?? null,
                  focus: lived.outcome.focus?.id ?? null,
                },
              }),
            )
          })

        yield* heartbeat({
          interval: HEARTBEAT_INTERVAL,
          breath,
          breathConfig,
          day: Effect.sync(localDay),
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
