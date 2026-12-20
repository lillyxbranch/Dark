import { APP_NAMES, type ToolDefinition } from "../computer/app"
import type {
  DeliveredManifest,
  Part,
  PartKind,
  PromptSectionPart,
  SensePart,
} from "./loader"
import { PART_KINDS } from "./loader"

/** What a part module exports: `part` (or a default), one object of one kind. */
const exportedPart = (module: unknown): unknown => {
  if (typeof module !== "object" || module === null) return undefined
  const record = module as { part?: unknown; default?: unknown }
  return record.part ?? record.default
}

export type PartShape =
  | { readonly ok: true; readonly part: Part }
  | { readonly ok: false; readonly message: string }

const isTool = (value: unknown): value is ToolDefinition => {
  if (typeof value !== "object" || value === null) return false
  const tool = value as Partial<ToolDefinition>
  return (
    typeof tool.name === "string" &&
    tool.name.length > 0 &&
    typeof tool.description === "string" &&
    typeof tool.handler === "function"
  )
}

/** A tool's verb: one lowercase word after the part's namespace. */
const TOOL_VERB = /^[a-z][a-z0-9_]*$/

/** A part's app name is a namespace: a lowercase token the machine can speak. */
const APP_NAMESPACE = /^[a-z][a-z0-9_-]*$/

/**
 * Whether a module really is the kind its manifest promises: a Sense starts, an
 * Actuator offers tools, a PromptSection renders. A mismatch is refused with
 * one plain line.
 *
 * The manifest is a claim, never a fact: a part must say its kind, and it must
 * be the promised one. An actuator's tools live under the part's own name, so a
 * part can extend the computer but never enter another app's namespace.
 */
export const validatePartShape = (manifest: DeliveredManifest, module: unknown): PartShape => {
  if (!(PART_KINDS as readonly string[]).includes(manifest.kind)) {
    return { ok: false, message: `it is a ${manifest.kind}, which is not a part kind` }
  }
  const exported = exportedPart(module)
  if (typeof exported !== "object" || exported === null) {
    return { ok: false, message: "it exports no part" }
  }
  const part = exported as Record<string, unknown>
  if (typeof part.kind !== "string" || part.kind.length === 0) {
    return { ok: false, message: `it does not say what kind of thing it is; the manifest says ${manifest.kind}` }
  }
  if (part.kind !== manifest.kind) {
    return { ok: false, message: `it is a ${part.kind}, not a ${manifest.kind}` }
  }
  const name = typeof part.name === "string" && part.name.length > 0 ? part.name : manifest.name

  switch (manifest.kind as PartKind) {
    case "sense":
      if (typeof part.start !== "function") return { ok: false, message: "a sense must start" }
      return {
        ok: true,
        part: { kind: "sense", name, start: part.start as SensePart["start"] },
      }
    case "actuator": {
      if (!Array.isArray(part.tools) || part.tools.length === 0 || !part.tools.every(isTool)) {
        return { ok: false, message: "an actuator must offer tools" }
      }
      if (!APP_NAMESPACE.test(name)) {
        return { ok: false, message: `"${name}" cannot be the name of an app` }
      }
      if ((APP_NAMES as readonly string[]).includes(name)) {
        return { ok: false, message: `"${name}" is already an app on this computer` }
      }
      const offered = new Set<string>()
      for (const tool of part.tools) {
        const [namespace, verb, ...rest] = tool.name.split(".")
        if (namespace !== name || verb === undefined || rest.length > 0 || !TOOL_VERB.test(verb)) {
          return { ok: false, message: `the tool ${tool.name} is not named ${name}.<verb>` }
        }
        if (offered.has(tool.name)) {
          return { ok: false, message: `the tool ${tool.name} is offered twice` }
        }
        offered.add(tool.name)
      }
      return { ok: true, part: { kind: "actuator", name, tools: part.tools } }
    }
    case "prompt-section": {
      if (typeof part.key !== "string" || part.key.length === 0) {
        return { ok: false, message: "a prompt section needs a key" }
      }
      if (typeof part.render !== "function") return { ok: false, message: "a prompt section must render" }
      const order = typeof part.order === "number" && Number.isFinite(part.order) ? part.order : 0
      return {
        ok: true,
        part: {
          kind: "prompt-section",
          name,
          key: part.key,
          order,
          render: part.render as PromptSectionPart["render"],
        },
      }
    }
  }
}

/** Why a well-shaped part cannot join the body: it would shadow what is already worn. */
export interface PartShadow {
  /** The real reason, for Dark's own log. */
  readonly reason: string
  /** What Vigil hears: an ordinary in-world line. */
  readonly message: string
}

/**
 * Whether wearing `candidate` would shadow a part already worn: the same app
 * name or tool, or the same prompt-section key. A part extends the body; it
 * never replaces a piece of it.
 */
export const shadowedBy = (candidate: Part, worn: readonly Part[]): PartShadow | null => {
  if (candidate.kind === "actuator") {
    const apps = worn.flatMap((part) => (part.kind === "actuator" ? [part.name] : []))
    if (apps.includes(candidate.name)) {
      return {
        reason: `an app named ${candidate.name} is already attached`,
        message: `Something called ${candidate.name} is already on my computer.`,
      }
    }
    const tools = new Set(
      worn.flatMap((part) => (part.kind === "actuator" ? part.tools.map((tool) => tool.name) : [])),
    )
    const clash = candidate.tools.find((tool) => tools.has(tool.name))
    if (clash !== undefined) {
      return {
        reason: `the tool ${clash.name} is already offered`,
        message: `Something called ${clash.name} is already on my computer.`,
      }
    }
  }
  if (candidate.kind === "prompt-section") {
    const keys = worn.flatMap((part) => (part.kind === "prompt-section" ? [part.key] : []))
    if (keys.includes(candidate.key)) {
      return {
        reason: `a prompt section with the key ${candidate.key} is already attached`,
        message: "That part of my thoughts is already spoken for.",
      }
    }
  }
  return null
}
