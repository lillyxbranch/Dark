import { Cause, Clock as EffectClock, Duration, Effect, Exit, Queue, Ref, Scope, Stream, type Semaphore } from "effect"
import { join } from "node:path"
import {
  applyPace,
  arrive,
  type Breath,
  type BreathConfig,
  decodeBreath,
  defaultBreathConfig,
  encodeBreath,
  energyNeedOf,
  energyOf,
  restoreBreath,
  spend,
} from "../../vigil/mind/rhythm/breathing"
import { fourthWallLeakEvent, makeTurnFiler } from "../../vigil/mind/tick/filing"
import { heartbeat } from "../../vigil/mind/rhythm/heartbeat"
import { makeInbox } from "../../vigil/mind/perception/inbox"
import { localDayName, momentAt } from "../../vigil/mind/rhythm/moment"
import type { Clock, World } from "../../vigil/mind/tick/ports"
import { chatSense, orderStatusSense, startSenses, type PerceivedInput, type Sense } from "../../vigil/mind/perception/senses"
import { lostAnnouncement, lostBeats, tickOnce, wake, WORLD_BEAT } from "../../vigil/mind/rhythm/survival"
import { makeSubconscious, type Decide, type Subconscious } from "../../vigil/mind/subconscious"
import { defaultTickLimits, runTick, type TickLimits } from "../../vigil/mind/tick/tick"
import { MAX_INBOX } from "../../vigil/mind/tick/working-memory"
import { availabilityOf } from "../../vigil/body/computer/computer"
import {
  PART_SENSE_QUEUE_CAPACITY,
  capPartOutput,
  filePartSource,
  guardPart,
  makePartLoader,
  storedParts,
  type LoadedPart,
  type PartsBody,
} from "../../vigil/body/parts/loader"
import type { PartHost } from "../../vigil/body/parts/host"
import { makeSandboxHost } from "../../vigil/body/parts/sandbox-host"
import type { SectionPart } from "../../vigil/mind/tick/working-memory"
import type { EventLog } from "../logging/event-log"
import type { Memory, Thread } from "../../vigil/mind/memory/store/memory"
import { SAVANT_TICK_MAX_TOKENS } from "../../providers/subq/config"
import type { ProviderCall } from "../../providers/subq/http"
import { makeSavant, type Savant } from "../../providers/subq/savant"
import { makeSnap } from "../../providers/subq/snap"
import { sleepModelFrom } from "../../vigil/mind/sleep/model"
import { closeDayPages, decay, distillEpisodes, linkNotes, mergeDuplicates, reflect, rehearse, sweep } from "../../vigil/mind/sleep/sleep"
import type { SleepTaskName } from "../../vigil/mind/sleep/schedule"
import { readJsonState } from "../../shared/read"
import { bootstrap } from "../../vigil/mind/identity/card"
import { makeSelfModel, selfRevisedEvent } from "../../vigil/mind/identity/self-model"
import { assembleComputer } from "./computer"
import { LAST_SLEEP_DAY_KEY, makeConsolidator } from "./consolidation"
import { makeMaintenance } from "./maintenance"
import { makeSleeper, sleepReserveOf } from "./sleep"
import type { ChatHub } from "../services/chat/bus"

export { LAST_SLEEP_DAY_KEY }

/** The wait between beats when no breath adapts it. */
export const HEARTBEAT_INTERVAL = "60 seconds" satisfies Duration.Input

/** Where the breath is kept in the mind, so a restart resumes the rhythm. */
export const BREATH_STATE_KEY = "breath"
/** Where the consecutive focus streak is kept so stagnation survives restarts. */
export const FOCUS_STREAK_STATE_KEY = "focus_streak"
/** Where the last announced lost count is kept, so a gap is spoken once, not every beat. */
export const LOST_ANNOUNCED_STATE_KEY = "lost_announced"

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

export interface LifeOptions {
  readonly log: EventLog
  /** The room's mind, already open; the caller owns its lifetime. */
  readonly memory: Memory
  /** This room's id and name in the world. */
  readonly roomId: string
  /** Where the world volume lives: orders out, inventory in. */
  readonly worldDir: string
  /**
   * Where the room's own data lives (its mind and logs). Defaults to the room
   * directory inside the world; `--data` may move it outside, and the part
   * sandbox must mask it wherever it is.
   */
  readonly dataDir?: string
  /** Operator notes left for this run, queued in the durable inbox. */
  readonly notes?: readonly string[]
  /** The rhythm's shape; defaults to the adaptive heartbeat's own. */
  readonly breath?: Partial<BreathConfig>
  /**
   * Runs when the day's hard stop (opt-in through `breath.hardStop`) ends the
   * heartbeat. The room uses it to end its own life cleanly.
   */
  readonly onStopped?: Effect.Effect<void>
  readonly limits?: TickLimits
  /**
   * The tick's mind; defaults to the Savant client reading the API key from
   * the environment. Tests hand in a scripted Savant.
   */
  readonly model?: Savant
  /** The subconscious's decision model; defaults to the Snap client. */
  readonly decide?: Decide
  /** Shared world chat hub, if running under Dark with multiple rooms. */
  readonly hub?: ChatHub
  /** Identity this room joins the chat under; defaults to `"Vigil"`. */
  readonly chatName?: string
  /** The world's shared SubQ request limiter, when the room runs under Dark. */
  readonly limiter?: Semaphore.Semaphore
  /**
   * Whether the Amazon app and its order feed exist in this room. The world
   * decides (off by default); a bare life keeps the old always-on behavior.
   */
  readonly amazon?: boolean
  /**
   * The isolate that evaluates parts; defaults to the sandboxed host.
   * Tests inject the in-process fake.
   */
  readonly host?: PartHost
}

/**
 * Start one room's life: the mind and body wired together, the heartbeat
 * breathing, the senses listening and the sleep jobs scheduled - until the
 * enclosing scope closes.
 *
 * This is the harness itself, with nothing between it and the model: no agent
 * framework, no host. The tick is `runTick`, which knows nothing about SubQ and
 * is exercised against fake ports in tests; the SubQ clients live behind the
 * `Model` and `Decide` ports; the room's machine is in `./computer`.
 */
export const startLife = (options: LifeOptions): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const { log, memory } = options
    // This boot's place in the room's life. One trace id ties every event and
    // model call of the boot together; the tick moves as the heartbeat does.
    let tickNumber = (memory.life()?.livedTicks ?? 0) + 1
    let bootNumber = (memory.life()?.boots ?? 0) + 1
    const traceId = Bun.randomUUIDv7()
    log.setContext({ room: options.roomId, tick: tickNumber, boot: bootNumber, traceId })
    yield* Effect.sync(() =>
      log.emit({ type: "vigil.boot", source: "vigil", data: { room: options.roomId } }),
    )
    yield* Effect.sync(() =>
      log.emit({ type: "vigil.identity", source: "vigil", data: { ...bootstrap.identity } }),
    )
    yield* Effect.sync(() =>
      log.emit({
        type: "vigil.bootstrap",
        source: "vigil",
        data: { memory: bootstrap.memory, goals: bootstrap.goals.length },
      }),
    )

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

    // What every SubQ request carries for tracing: which room, which tick,
    // which boot, which trace. Never a prompt, a key or anything Vigil said or saw.
    const metadata = (): Record<string, string | number> => ({
      room: options.roomId,
      tick: tickNumber,
      boot: bootNumber,
      traceId,
    })

    // Every model call is an event: which model, for what, on which attempt,
    // how it went, how long it waited and what it spent. Never a prompt, a key
    // or anything Vigil said or saw.
    const observeProvider = (call: ProviderCall): void =>
      log.emit({ type: "provider.call", source: "vigil", data: { ...call } })

    // The two SubQ clients behind the harness's ports: Savant thinks the
    // ticks, Snap makes the cheap judgments. Both get the room's own key,
    // a base cache key per Vigil - each role suffixes its own, so the turn's
    // shared prefix is cached - and a real output cap so a runaway answer is
    // cut, not left to the window.
    const savant =
      options.model ??
      makeSavant({
        promptCacheKey: `vigil:${options.roomId}`,
        maxTokens: SAVANT_TICK_MAX_TOKENS,
        metadata,
        ...(options.limiter === undefined ? {} : { limiter: options.limiter }),
        log,
        onProviderCall: observeProvider,
      })
    const decide =
      options.decide ??
      makeSnap({
        metadata,
        ...(options.limiter === undefined ? {} : { limiter: options.limiter }),
        onProviderCall: observeProvider,
      })

    // The subconscious: Snap judges what deserves attention, and the
    // deterministic heuristic takes over whenever Snap cannot answer.
    const subconscious = yield* makeSubconscious(decide)
    // Judgments are the harness's, but never invisible: each one is logged.
    const judged: Subconscious = {
      judgeInput: (text) =>
        subconscious.judgeInput(text).pipe(
          Effect.tap((judgment) =>
            Effect.sync(() => log.emit({ type: "vigil.salience", source: "vigil", data: { text, ...judgment } })),
          ),
        ),
      judgeEpisode: (episode) =>
        subconscious.judgeEpisode(episode).pipe(
          Effect.tap((judgment) =>
            Effect.sync(() =>
              log.emit({
                type: "vigil.importance",
                source: "vigil",
                data: {
                  text: episode.text,
                  importance: judgment.importance,
                  judgedBy: judgment.source,
                  ...(judgment.valence === undefined ? {} : { valence: judgment.valence }),
                  ...(judgment.valenceSource === undefined ? {} : { valenceSource: judgment.valenceSource }),
                },
              }),
            ),
          ),
        ),
      judgeTick: (tick) => subconscious.judgeTick(tick),
      judgeLinks: (pairs) => subconscious.judgeLinks(pairs),
      judgeSelfDrift: (input) => subconscious.judgeSelfDrift(input),
      matchFocus: (focusText, threads) => subconscious.matchFocus(focusText, threads),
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
    const machine = yield* assembleComputer({
      log,
      memory,
      roomId: options.roomId,
      worldDir: options.worldDir,
      parts,
      amazon: options.amazon ?? true,
      ...(options.hub === undefined ? {} : { hub: options.hub }),
      ...(options.chatName === undefined ? {} : { chatName: options.chatName }),
    })
    const computer = machine.computer
    const availability = availabilityOf(computer)

    const partSections = yield* Ref.make<readonly SectionPart[]>([])
    // The host owns every part fiber. This scope is only the host lifecycle
    // handle: closing it releases the parts' sense scopes before the host goes.
    const hostScope = yield* Scope.make("sequential")
    const hostPartScopes = new Map<string, Scope.Closeable>()

    const registerPart = (loaded: LoadedPart): Effect.Effect<void> =>
      Effect.gen(function* () {
        const part = guardPart(loaded.part, {
          partId: loaded.record.partId,
          onFault: (partId, reason, faults) =>
            log.emit({
              type: "vigil.part.failed",
              source: "vigil",
              data: { part: partId, reason, faults },
            }),
          onQuarantine: (partId, name) =>
            Effect.gen(function* () {
              log.emit({
                type: "vigil.part.quarantined",
                source: "vigil",
                data: { part: partId, name },
              })
              if (loader !== undefined) {
                yield* loader.deactivate(partId, new Date().toISOString()).pipe(Effect.asVoid)
              }
            }),
        })
        log.emit({
          type: "vigil.part",
          source: "vigil",
          data: { part: loaded.record.partId, kind: part.kind, active: true },
        })
        if (part.kind === "actuator") {
          computer.attach({ name: part.name, summary: part.name, tools: part.tools })
          return
        }
        if (part.kind === "prompt-section") {
          // The section's text is rendered by the host at tick start, not here:
          // a hosted part is never entered synchronously from Dark.
          const section: SectionPart = {
            key: part.key,
            order: part.order,
            render: (state) => host.render(loaded.record.partId, state),
          }
          yield* Ref.update(partSections, (sections) =>
            [...sections.filter((entry) => entry.key !== part.key), section].sort((a, b) => a.order - b.order),
          )
          return
        }
        // A sense runs in its own scope with a bounded dropping queue so it can never OOM.
        // The host runs the part's fiber; Dark holds the scope that stops it.
        const child = yield* Scope.fork(hostScope)
        hostPartScopes.set(loaded.record.partId, child)
        const heard = yield* Queue.dropping<string>(PART_SENSE_QUEUE_CAPACITY)
        const sense: Sense = {
          name: part.name,
          inputs: Stream.fromQueue(heard).pipe(Stream.map((text) => ({ sense: part.name, text }))),
        }
        yield* Scope.provide(child)(
          Effect.all(
            [
              part.start((text) => Queue.offer(heard, capPartOutput(text)).pipe(Effect.asVoid)).pipe(Effect.forkScoped),
              startSenses([sense], inbox, judged),
            ],
            { discard: true },
          ),
        ).pipe(
          // A sense that could not attach must not leave a fiber behind in the host.
          Effect.onError(() =>
            Effect.gen(function* () {
              hostPartScopes.delete(loaded.record.partId)
              yield* Scope.close(child, Exit.void)
            }),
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
          const child = hostPartScopes.get(loaded.record.partId)
          if (child !== undefined) {
            hostPartScopes.delete(loaded.record.partId)
            yield* Scope.close(child, Exit.void)
          }
        }
      })

    // The isolate that evaluates parts. Its own misfortunes are reported on a
    // queue and handled by the body, never from inside the host: a quarantine
    // has to go through the loader that knows what was attached.
    const quarantined = yield* Queue.unbounded<{ readonly partId: string; readonly reason: string }>()
    const inventoryDir = join(options.worldDir, "rooms", options.roomId, "inventory")
    const host =
      options.host ??
      (yield* makeSandboxHost({
        inventoryDir,
        // A part sees the world's volume and the room's mind only as empty
        // shelves: its own inventory is mounted back after the mask. `--data`
        // can put the mind outside the world, so both are named.
        maskedPaths: [
          options.worldDir,
          ...(options.dataDir === undefined ? [] : [options.dataDir]),
        ],
        onQuarantine: (partId, reason) => Queue.offerUnsafe(quarantined, { partId, reason }),
        onLog: (event) => log.emit({ type: "vigil.part.host", source: "vigil", data: { ...event } }),
      }))
    // Shutdown order: the parts stop before the host they run in goes away.
    yield* Effect.addFinalizer(() => Effect.flatMap(Scope.close(hostScope, Exit.void), () => host.close))
    yield* Stream.fromQueue(quarantined).pipe(
      Stream.runForEach(({ partId, reason }) =>
        Effect.gen(function* () {
          log.emit({ type: "vigil.part.quarantined", source: "vigil", data: { part: partId, reason } })
          if (loader !== undefined) {
            yield* loader.deactivate(partId, new Date().toISOString()).pipe(Effect.asVoid)
          }
        }),
      ),
      Effect.forkScoped,
    )

    loader = makePartLoader({
      source: filePartSource(inventoryDir),
      registry,
      host,
      onError: (partId, message) =>
        log.emit({ type: "vigil.part.failed", source: "vigil", data: { part: partId, message } }),
      hooks: {
        load: (loaded) => Effect.suspend(() => registerPart(loaded)),
        unload: (loaded) => Effect.suspend(() => unregisterPart(loaded)),
      },
    })

    // Chat and order status are heard only through a working computer, and
    // every live input is judged before it may interrupt me.
    yield* startSenses(
      [
        chatSense(machine.bus.incoming, availability, (message) =>
          machine.chatLog.append({ from: message.from, text: message.text, ts: new Date().toISOString() }),
        ),
        orderStatusSense(machine.orderFeed.changes, availability),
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
    tickNumber = reconciled.life.livedTicks + 1
    bootNumber = reconciled.life.boots
    log.setContext({ tick: tickNumber, boot: bootNumber })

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

    // How many ticks in a row failed on the same work: a retried tick thinks harder.
    const failures = yield* Ref.make(0)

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

    // The last lost count spoken: a gap is announced once, not on every beat.
    // Kept in the mind so a restart does not repeat what was already said.
    const readAnnouncedLost = (): number => {
      const raw = memory.readState(LOST_ANNOUNCED_STATE_KEY)
      const parsed = raw === null ? Number.NaN : Number(raw)
      return Number.isFinite(parsed) ? Math.max(0, parsed) : 0
    }
    const announcedLost = yield* Ref.make(readAnnouncedLost())

    const world: World = {
      computer,
      moment: () =>
        Effect.gen(function* () {
          const now = yield* clock.now()
          const current = currentLife()
          // Lost time is cumulative; only what grew since the last announcement
          // is news, and speaking it marks it as said.
          const news = lostAnnouncement(current, yield* Ref.get(announcedLost))
          if (news.delta > 0) {
            yield* Ref.set(announcedLost, news.announced)
            yield* Effect.sync(() => memory.writeState(LOST_ANNOUNCED_STATE_KEY, String(news.announced)))
          }
          const moment = momentAt({
            worldBeat: current.worldBeats,
            localBeat: current.livedTicks,
            wall: now,
            bornAt: new Date(current.bornAt),
            lostDelta: news.delta,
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

    const readFocusStreak = (): { readonly id: string | null; readonly beats: number } => {
      const parsed = readJsonState(memory, FOCUS_STREAK_STATE_KEY)
      if (parsed === null) return { id: null, beats: 0 }
      return {
        id: typeof parsed.id === "string" ? parsed.id : null,
        beats: typeof parsed.beats === "number" && Number.isFinite(parsed.beats) ? parsed.beats : 0,
      }
    }
    const focusStreak = yield* Ref.make(readFocusStreak())
    const lifeScope = yield* Effect.scope

    // Autonomic post-tick filer: low-effort structured pass after each natural beat.
    // A leak of the machinery's language is logged for the harness, never shown to Vigil.
    const filer = makeTurnFiler(
      (prompt, format, opts) => savant.generate(prompt, { responseFormat: format, effort: opts.effort }),
      (leak) => log.emit(fourthWallLeakEvent(leak)),
    )

    // Sleep model is built before the tick loop so continuous mini-consolidation
    // and local day rollovers can run without overlapping.
    const sleepModel = sleepModelFrom((prompt, format, opts) =>
      savant.generate(prompt, {
        ...(format === undefined ? {} : { responseFormat: format }),
        ...(opts?.effort === undefined ? {} : { effort: opts.effort }),
      }),
    )

    // One maintenance worker per room: the cron hands it sleep jobs and it
    // runs them one at a time, sharing its one permit with continuous
    // consolidation so the two kinds of sleep never overlap.
    const maintenance = yield* makeMaintenance({
      onError: (name, cause) =>
        log.emit({
          type: `vigil.sleep.${name}.failed`,
          source: "vigil",
          data: { cause: Cause.pretty(cause) },
        }),
      onDrop: (name) =>
        log.emit({ type: "vigil.maintenance.dropped", source: "vigil", data: { job: name } }),
    })

    const maybeConsolidate = yield* makeConsolidator({
      memory,
      sleepModel,
      subconscious: judged,
      self,
      log,
      scope: lifeScope,
      semaphore: maintenance.semaphore,
    })

    // The night's work, run from the body's sleep beats: each task is one
    // bounded job of consolidation, handed to the room's one worker. The
    // queue, the pressure and the reserve are the sleeper's own state.
    const sleepPorts = { memory, model: sleepModel, judgeLinks: judged.judgeLinks, today: localDay }
    const nightJobs: Record<SleepTaskName, Effect.Effect<unknown, unknown>> = {
      "day pages": closeDayPages(sleepPorts),
      distillation: distillEpisodes(sleepPorts),
      deduplication: mergeDuplicates(memory, judged.judgeLinks),
      linking: linkNotes(sleepPorts),
      reflection: reflect(sleepPorts),
      decay: decay(sleepPorts),
      rehearsal: rehearse(sleepPorts),
      housekeeping: Effect.gen(function* () {
        const now = yield* clock.now()
        return sweep(memory, now)
      }),
    }
    const sleeper = yield* makeSleeper({
      memory,
      log,
      maintenance,
      jobs: nightJobs,
      reserve: sleepReserveOf(breathConfig.dailyBudget),
      costPerTask: breathConfig.costPerTick,
      localBeat: currentLife().livedTicks,
      missedBeats: reconciled.missedBeats,
      tokensPerDay: breathConfig.dailyBudget,
    })

    const tick = (inputs: readonly PerceivedInput[]) =>
      Effect.gen(function* () {
        // The tick's identity is its ordinal: a retry keeps it, a lived tick
        // moves on. It is known before anything is logged, so every event of
        // the tick - inputs included - carries it in the envelope.
        tickNumber = currentLife().livedTicks + 1
        log.setContext({ tick: tickNumber })
        // The body speaks first: a sleeping beat is the night's, not a waking
        // turn, and it decides on its own when the night is over.
        const sleep = yield* sleeper.begin(currentLife().livedTicks)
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
        // Asleep: the night's work already ran, and the waking turn does not.
        // Nothing is charged to the waking breath for it.
        if (sleep.asleep) return 0
        const lived = yield* tickOnce({
          memory,
          clock,
          life: currentLife(),
          tick: (input) =>
            Effect.gen(function* () {
              const current = yield* Ref.get(focus)
              const streakState = yield* Ref.get(focusStreak)
              const currentStreak =
                current !== null && streakState.id === current.id ? streakState.beats : 0
              const sections = yield* Ref.get(partSections)
              const attempt = (yield* Ref.get(failures)) + 1
              // How much of the day's budget is gone is felt before the turn,
              // so an exhausted breath is lived as fatigue, not logged after.
              const energy = energyNeedOf(yield* Ref.get(breath), breathConfig)
              yield* Effect.sync(() =>
                log.emit({
                  type: "vigil.tick.start",
                  source: "vigil",
                  data: {
                    beat: tickNumber,
                    inputs: input.inbox?.length ?? 0,
                    focus: current?.id ?? null,
                    attempt,
                  },
                }),
              )
              const outcome = yield* runTick(
                {
                  ...input,
                  focus: current,
                  focusStreak: currentStreak,
                  sections,
                  attempt,
                  energy,
                  sleepiness: sleep.sleepiness,
                  wakeEffort: sleep.wakeEffort,
                },
                { model: savant, memory, world, clock, self, subconscious: judged, filer },
                options.limits ?? defaultTickLimits,
              )
              // Input in front of me keeps me quick: the rhythm drops to its floor.
              if ((input.inbox?.length ?? 0) > 0) {
                yield* Ref.update(breath, (before) => arrive(before, breathConfig))
              }
              return outcome
            }),
        }).pipe(
          // The retry counter: reset by a lived tick, raised by a failed one.
          Effect.tap(() => Ref.set(failures, 0)),
          Effect.tapError(() => Ref.update(failures, (count) => count + 1)),
        )
        // A just-added loop has no id until its commit is applied: only stored
        // threads are carried into the next tick.
        const carriedFocus = lived.outcome.focus !== null && lived.outcome.focus.id !== undefined
          ? lived.outcome.focus
          : null
        yield* Ref.set(focus, carriedFocus)
        const nextStreak = yield* Ref.updateAndGet(focusStreak, (prev) => {
          const nextId = carriedFocus?.id ?? null
          if (nextId === null) return { id: null, beats: 0 }
          return { id: nextId, beats: prev.id === nextId ? prev.beats + 1 : 1 }
        })
        memory.writeState(FOCUS_STREAK_STATE_KEY, JSON.stringify(nextStreak))
        // What could not fit in this tick still waits in the durable inbox:
        // keep the next beat at the floor so it is lived soon, not after a
        // long idle breath. Otherwise let Snap's autonomic pace guide the wait.
        if (memory.pendingInbox(1).length > 0) {
          yield* Ref.update(breath, (before) => arrive(before, breathConfig))
        } else if (lived.outcome.pace !== undefined) {
          const nextPace = lived.outcome.pace
          yield* Ref.update(breath, (before) => applyPace(before, nextPace, breathConfig))
        }
        // Staying awake past what the light allows is possible, but the body
        // slows the rhythm for it: resistance is paid in pace.
        if (sleep.wakeEffort > 0) {
          yield* Ref.update(breath, (before) => applyPace(before, "quiet", breathConfig))
        }
        // What this waking beat spent and touched feeds the pressure that
        // decides the next sleep.
        const spentNow =
          lived.outcome.usage === undefined
            ? breathConfig.costPerTick
            : lived.outcome.usage.input + lived.outcome.usage.output
        yield* sleeper.lived({ tokens: spentNow, toolCalls: lived.outcome.toolCalls })
        yield* maybeConsolidate(lived.life.livedTicks, localDay())
        const energy = energyNeedOf(spend(yield* Ref.get(breath), spentNow, localDay()), breathConfig)
        yield* Effect.sync(() =>
          log.emit({
            type: "vigil.tick",
            source: "vigil",
            data: {
              beat: tickNumber,
              durationMs: lived.outcome.durationMs,
              energy,
              toolCalls: lived.outcome.toolCalls,
              drives: lived.outcome.commit.drives,
              episode: lived.written.episode?.id ?? null,
              linger: lived.written.linger,
              thread: lived.written.thread?.id ?? null,
              focus: carriedFocus?.id ?? null,
              effort: lived.outcome.effort,
              effortSource: lived.outcome.effortSource,
              attentionSource: lived.outcome.attentionSource,
              ...(lived.outcome.valenceSource === undefined ? {} : { valenceSource: lived.outcome.valenceSource }),
              ...(lived.outcome.usage === undefined
                ? {}
                : {
                    inputTokens: lived.outcome.usage.input,
                    outputTokens: lived.outcome.usage.output,
                    ...(lived.outcome.usage.reasoning === undefined
                      ? {}
                      : { reasoningTokens: lived.outcome.usage.reasoning }),
                    ...(lived.outcome.usage.cached === undefined
                      ? {}
                      : { cachedTokens: lived.outcome.usage.cached }),
                  }),
            },
          }),
        )
        // What the turn spent, so the breath is charged the real amount.
        return lived.outcome.usage === undefined
          ? undefined
          : lived.outcome.usage.input + lived.outcome.usage.output
      })

    yield* heartbeat({
      interval: HEARTBEAT_INTERVAL,
      breath,
      breathConfig,
      localDay: Effect.sync(localDay),
      inbox,
      // Working memory carries at most this many inputs; the rest stay in
      // the inbox and wake the next tick immediately.
      maxInputsPerTick: MAX_INBOX,
      // Sleep holds the inbox and keeps its own fixed cadence: neither input
      // nor budget may stretch or cut a night short.
      resting: sleeper.asleep,
      restInterval: Duration.millis(breathConfig.baseMs),
      tick,
      onStopped: Effect.gen(function* () {
        const final = yield* Ref.get(breath)
        yield* Effect.sync(() =>
          log.emit({
            type: "vigil.budget.stop",
            source: "vigil",
            data: { spent: final.spent, budget: breathConfig.dailyBudget },
          }),
        )
        if (options.onStopped !== undefined) yield* options.onStopped
      }),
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

    // Shutdown order: the worker stops taking jobs, its running task is
    // interrupted and awaited within the grace period - all before the mind
    // closes. Sleep itself is beat-driven now, so there is no cron to stop.
    yield* Effect.addFinalizer(() => maintenance.close)

    yield* Effect.sync(() => log.emit({ type: "vigil.ready", source: "vigil", data: {} }))
    yield* Effect.addFinalizer(() => Effect.sync(() => log.emit({ type: "vigil.shutdown", source: "vigil", data: {} })))
  })
