import { Plugin } from "@opencode/plugin/effect"
import { Effect, Scope, Stream } from "effect"
import type { EventLog } from "../logging/event-log"
import { bootstrap } from "../self/identity"

/** The one plugin a Vigil boots with. */
export const VIGIL_PLUGIN_ID = "vigil"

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
 * The Vigil plugin: the harness's foothold inside the embedded OpenCode host.
 *
 * At boot it announces itself, logs its identity card and bootstrap state,
 * forwards every public OpenCode event into the harness event log, and says it
 * is ready. The subscription is a scoped fiber, so closing the plugin scope
 * (SIGINT, host shutdown) interrupts it and the finalizer logs the farewell.
 */
export const makeVigilPlugin = (log: EventLog) =>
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
        yield* ctx.event
          .subscribe()
          .pipe(Stream.runForEach((event) => Effect.sync(() => openCodeEventRecorder(log)(event))), Effect.forkScoped)
        yield* Effect.sync(() => log.emit({ type: "vigil.ready", source: "vigil", data: {} }))
        yield* Effect.addFinalizer(() => Effect.sync(() => log.emit({ type: "vigil.shutdown", source: "vigil", data: {} })))
      }),
  })
