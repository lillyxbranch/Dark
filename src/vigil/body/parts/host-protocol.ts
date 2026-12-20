import type { Field } from "../computer/app"
import type { DeliveredManifest, PromptSectionState } from "./loader"

/**
 * The wire contract between Dark and a part host.
 *
 * Dark sends requests (load, unload, start, stop, call, render, ping); the host
 * answers them and sends notices back (a sense's emission, an internal log
 * line). Both sides import these names so a rename can never silently drift.
 */

export const HOST_METHODS = {
  load: "part.load",
  unload: "part.unload",
  senseStart: "sense.start",
  senseStop: "sense.stop",
  toolCall: "tool.call",
  sectionRender: "section.render",
  ping: "ping",
  shutdown: "shutdown",
} as const

export const HOST_NOTICES = {
  senseEmit: "sense.emit",
  senseFailed: "sense.failed",
  log: "log",
} as const

/** A tool as the host describes it: everything but the handler, which stays inside. */
export interface HostToolDescriptor {
  readonly name: string
  readonly description: string
  readonly fields?: readonly Field[]
}

/** What the host says about a part it evaluated: enough to build its Dark-side proxy. */
export interface HostPartDescriptor {
  readonly kind: "sense" | "actuator" | "prompt-section"
  readonly name: string
  readonly tools?: readonly HostToolDescriptor[]
  readonly key?: string
  readonly order?: number
}

export interface HostLoadParams {
  readonly partId: string
  readonly manifest: DeliveredManifest
  readonly source: string
}

export interface HostSenseParams {
  readonly partId: string
}

export interface HostToolCallParams {
  readonly partId: string
  readonly toolName: string
  readonly input: unknown
  /** The wall-clock facts a tool may use; effects and callbacks stay local. */
  readonly at: { readonly beat: number; readonly worldBeat?: number; readonly day: string; readonly wall: string }
}

export interface HostSectionRenderParams {
  readonly partId: string
  readonly state: PromptSectionState
}

export interface HostSenseEmitNotice {
  readonly partId: string
  readonly text: string
}

/** A sense's start ended in failure; the part is a fault candidate. */
export interface HostSenseFailedNotice {
  readonly partId: string
  readonly reason: string
}

export interface HostLogNotice {
  readonly partId?: string
  readonly level: "info" | "error"
  readonly message: string
}
