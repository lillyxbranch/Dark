import { Plugin } from "@opencode/plugin/effect"
import { Cause, Clock as EffectClock, type Duration, Effect, Exit, Queue, Ref, Scope, Stream } from "effect"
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
import { heartbeat } from "../brain/heartbeat"
import { makeInbox } from "../brain/inbox"
import { localDayName, momentAt } from "../brain/moment"
import type { Clock, World } from "../brain/ports"
import { chatSense, orderStatusSense, startSenses, type PerceivedInput, type Sense } from "../brain/senses"
import { lostBeats, tickOnce, wake, WORLD_BEAT } from "../brain/survival"
import { makeSubconscious, type Subconscious } from "../brain/subconscious"
import { defaultTickLimits, runTick, type TickLimits } from "../brain/tick"
import { MAX_INBOX } from "../brain/working-memory"
import { availabilityOf } from "../computer/computer"
import { filePartSource, makePartLoader, storedParts, type LoadedPart, type PartsBody, type PromptSectionPart } from "../computer/parts"
import type { EventLog } from "../logging/event-log"
import { makeMemory, type Memory, type Thread } from "../memory/memory"
import { localEmbedding } from "../memory/embedding"
import { pinVigilModel, SAVANT } from "../models/model"
import { sleepModelFrom } from "../sleep/model"
import { bunCron, scheduleSleep, sleepJobs, type Cron } from "../sleep/schedule"
import { bootstrap } from "../self/identity"
import { makeSelfModel, selfRevisedEvent } from "../self/self-model"
import { assembleComputer } from "./computer"
import { harnessToolNames, makeHostAdapter } from "./host"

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

/**
 * The Vigil plugin: the harness's foothold inside the embedded OpenCode host.
 *
 * It owns one persistent session and the heartbeat that keeps prompting it.
 * Working memory is pushed into every model call through the session context
 * hook; the rest tool ends a turn. The tick itself is `runTick`, which knows
 * nothing about OpenCode and is exercised against fake ports in tests; the
 * host-specific half lives in `./host`, the room's machine in `./computer`.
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

        // The wall clock comes from Effect's Clock service - never a fresh
        // `new Date()` - so a test clock can drive the whole room.
        const clock: Clock = { now: () => Effect.map(EffectClock.currentTimeMillis, (millis) => new Date(millis)) }

        // One persistent session for the whole life of the process, then the
        // host adapter that hides everything OpenCode-shaped behind it.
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
        const host = yield* makeHostAdapter(ctx, log, session.id)

        // The subconscious: Snap judges what deserves attention, and the
        // deterministic heuristic takes over whenever Snap cannot answer.
        const subconscious = yield* makeSubconscious(host.decide)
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
          judgeEpisode: (episode) =>
            subconscious.judgeEpisode(episode).pipe(
              Effect.tap((importance) =>
                Effect.sync(() =>
                  log.emit({
                    type: "vigil.importance",
                    source: "vigil",
                    data: { text: episode.text, importance },
                  }),
                ),
              ),
            ),
        }

        // What the room hears, and where what it hears waits.
        const inbox = yield* makeInbox<PerceivedInput>()

        // The body: parts attach through the loader, which the Amazon app wears.
        // The loader is built after the machine (its hooks drive it), so the app
        // gets a forwarding body that is filled in before anything can call it.
        const registry = storedParts(memory)
        let loader: ReturnType<typeof makePartLoader> | undefined
        const parts: PartsBody = {
          all: () => loader?.all() ?? [],
          get: (partId) => loader?.get(partId),
          activate: (partId, at) =>
            loader?.activate(partId, at) ?? Effect.succeed({ ok: false as const, message: "My body is not ready." }),
          deactivate: (partId, at) =>
            loader?.deactivate(partId, at) ?? Effect.succeed({ ok: false as const, message: "My body is not ready." }),
        }

        // The computer is the whole external world: the room's only hands.
        const roomId = options.roomId ?? basename(ctx.location.directory)
        const worldDir = options.worldDir ?? join(ctx.location.directory, "world")
        const machine = yield* assembleComputer({ log, memory, roomId, worldDir, parts })
        const computer = machine.computer
        const availability = availabilityOf(computer)

        const partSections = yield* Ref.make<readonly PromptSectionPart[]>([])
        const partScope = yield* Scope.make("sequential")
        yield* Effect.addFinalizer(() => Scope.close(partScope, Exit.void))
        const partScopes = new Map<string, Scope.Closeable>()

        const registerPart = (loaded: LoadedPart): Effect.Effect<void> =>
          Effect.gen(function* () {
            const part = loaded.part
            log.emit({
              type: "vigil.part",
              source: "vigil",
              data: { part: loaded.record.partId, kind: part.kind, active: true },
            })
            if (part.kind === "actuator") {
              computer.attach({ name: part.name, summary: `a part of me: ${part.name}`, tools: part.tools })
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
            if (part.kind === "actuator") computer.detach(part.name)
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

        loader = makePartLoader({
          source: filePartSource(join(worldDir, "inventory", roomId)),
          registry,
          onError: (partId, message) =>
            log.emit({ type: "vigil.part.failed", source: "vigil", data: { part: partId, message } }),
          hooks: {
            load: (loaded) => Effect.suspend(() => registerPart(loaded)),
            unload: (loaded) => Effect.suspend(() => unregisterPart(loaded)),
          },
        })

        // Chat and order status are heard only through a working computer, and
        // every live input is judged before it may interrupt me.
        yield* startSenses([chatSense(machine.bus.incoming, availability), orderStatusSense(machine.orderFeed.changes, availability)], inbox, judged)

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
        const currentAt = yield* Ref.make({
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
          computer,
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

        yield* host.registerHarnessTools()
        yield* host.registerComputerTools(computer)

        // The room is sealed by its tool set: whatever the host brings - its
        // shell, web, files, skills, questions, automations, session or MCP
        // tools - is taken away, leaving only what is Vigil's own body.
        yield* host.seal(() => [...harnessToolNames, ...computer.tools().map((tool) => tool.name)])

        // Perceive the host before the heartbeat can prompt it, so no turn is missed.
        yield* host.perceive()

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
              for (const input of inputs) memory.enqueueInbox({ item: input.text, source: input.sense })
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
                    { model: host.model, memory, world, clock, self, subconscious: judged },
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
