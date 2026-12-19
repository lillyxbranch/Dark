import { OpenCode } from "@opencode/sdk/effect"
import { Effect } from "effect"
import type { EventLog } from "./logging/event-log"
import { makeVigilPlugin, type VigilPluginOptions } from "./plugin/vigil"

export interface BootOptions {
  readonly log: EventLog
  /** The location Vigil lives in (normally the process working directory). */
  readonly directory: string
  /**
   * Inline OpenCode configuration. The daemon leaves this unset and reads the
   * project's `opencode.jsonc`; tests pass `"{}"` so no outside config (or MCP
   * server) leaks into them.
   */
  readonly configContent?: string
  /** Room-specific harness options: the mind's file, the room's id. */
  readonly pluginOptions?: VigilPluginOptions
}

const describeCause = (cause: unknown): unknown =>
  cause instanceof Error ? { name: cause.name, message: cause.message } : String(cause)

/**
 * Boot the embedded OpenCode host in-process and register exactly one plugin:
 * Vigil itself. Acquiring the Location is what starts the plugin and therefore
 * what makes Vigil wake and begin logging.
 *
 * Requires a Scope: closing it releases the host, the Location, the plugin and
 * its event subscription.
 */
export const boot = (options: BootOptions) =>
  Effect.gen(function* () {
    const opencode = yield* OpenCode.create({
      config: {
        directory: options.directory,
        ...(options.configContent === undefined ? {} : { content: options.configContent }),
      },
      // Vigil's provider and models are declared in opencode.jsonc, so the
      // models.dev catalog is not needed - and not fetching it keeps boot offline.
      models: { fetch: false },
      plugins: [makeVigilPlugin(options.log, options.pluginOptions)],
      log: {
        // OpenCode's info logs mirror the event stream we already forward, so
        // keep only warnings and errors from the host itself.
        level: "warn",
        emit: (entry) =>
          options.log.emit({
            type: "host.log",
            source: "host",
            data: {
              level: entry.level,
              message: entry.message,
              ...(entry.attributes === undefined ? {} : { attributes: entry.attributes }),
              ...(entry.cause === undefined ? {} : { cause: describeCause(entry.cause) }),
            },
          }),
      },
    })

    const location = yield* opencode.location.get({ location: { directory: options.directory } })

    return { opencode, location }
  })
