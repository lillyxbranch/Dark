import { Cause, Effect, Exit } from "effect"
import { pathToFileURL } from "node:url"
import { adaptPartHandler } from "./adapt"
import type { DeliveredPart, Part, PromptSectionState } from "./loader"
import { capPartOutput } from "./sandbox"
import { validatePartShape } from "./validate"

/**
 * The part host: the only place a delivered part's code is ever evaluated.
 *
 * Dark reads inventory, checks the source statically and speaks to a host;
 * the host evaluates the module, validates its shape against the manifest and
 * hands back a part whose entry points are proxied. The production host is an
 * isolated Bun subprocess (see `sandbox-host.ts`); tests use the in-process
 * fake below, which keeps the same port and the same shape validation.
 */

export type HostLoad =
  | { readonly ok: true; readonly part: Part }
  | {
      readonly ok: false
      /** Technical reason for Dark's log; never shown to Vigil. */
      readonly reason: string
      /** The host cannot run parts at all right now: the room refuses new ones. */
      readonly unavailable?: boolean
    }

export interface PartHost {
  /** Whether parts can be evaluated at all; false when the sandbox is missing. */
  readonly available: boolean
  /** Why parts cannot load, for the internal log. */
  readonly unavailableReason?: string
  readonly load: (delivered: DeliveredPart) => Effect.Effect<HostLoad>
  /** Forget a part and stop whatever it started. */
  readonly unload: (partId: string) => Effect.Effect<void>
  /** Render one attached prompt section, bounded by the host's timeout. */
  readonly render: (partId: string, state: PromptSectionState) => Effect.Effect<string>
  /** Part ids whose sense the host still runs; empty once a part is unloaded. */
  readonly running: () => readonly string[]
  readonly close: Effect.Effect<void>
}

export interface InProcessHostOptions {
  /**
   * How a delivered module is evaluated. Defaults to a real `import()`.
   * Injecting it lets loader tests keep every behavior without touching disk.
   */
  readonly importModule?: (path: string) => Promise<unknown>
}

/**
 * A host that runs parts in Dark's own process.
 *
 * This is the fake the loader and harness tests are written against: it keeps
 * the port's semantics (evaluate, validate, render, forget, report running
 * senses) without a subprocess. It must never be the production host - parts
 * are untrusted - and it does not stand in for the production host's module
 * resolution either: the `effect` shim is served by the sandboxed host.
 */
export const inProcessHost = (options: InProcessHostOptions = {}): PartHost => {
  const importModule = options.importModule ?? ((path: string) => import(pathToFileURL(path).href))
  const parts = new Map<string, Part>()
  const running = new Set<string>()

  return {
    available: true,

    load: (delivered) =>
      Effect.gen(function* () {
        const attempt = yield* Effect.exit(
          Effect.tryPromise({
            try: () => importModule(delivered.modulePath),
            catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
          }),
        )
        if (Exit.isFailure(attempt)) {
          return {
            ok: false as const,
            reason: `import failed: ${Cause.pretty(attempt.cause)}`,
          }
        }
        const shape = validatePartShape(delivered.manifest, attempt.value)
        if (!shape.ok) return { ok: false as const, reason: `shape: ${shape.message}` }
        const hosted = shape.part
        const part: Part =
          hosted.kind === "sense"
            ? {
                ...hosted,
                start: (emit) => {
                  running.add(delivered.manifest.id)
                  return hosted.start(emit).pipe(
                    Effect.ensuring(Effect.sync(() => running.delete(delivered.manifest.id))),
                  )
                },
              }
            : hosted.kind === "actuator"
              ? {
                  ...hosted,
                  tools: hosted.tools.map((tool) => ({ ...tool, handler: adaptPartHandler(tool.handler) })),
                }
              : hosted
        parts.set(delivered.manifest.id, part)
        return { ok: true as const, part }
      }),

    unload: (partId) =>
      Effect.sync(() => {
        running.delete(partId)
        parts.delete(partId)
      }),

    render: (partId, state) =>
      Effect.sync(() => {
        const part = parts.get(partId)
        if (part === undefined || part.kind !== "prompt-section") return ""
        try {
          return capPartOutput(part.render(state))
        } catch {
          // A broken section renders as nothing; its faults are the guard's business.
          return ""
        }
      }),

    running: () => [...running],

    close: Effect.void,
  }
}
