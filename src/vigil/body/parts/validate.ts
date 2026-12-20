import type { ToolDefinition } from "../computer/app"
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

/**
 * Whether a module really is the kind its manifest promises: a Sense starts, an
 * Actuator offers tools, a PromptSection renders. A mismatch is refused with
 * one plain line.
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
  if (part.kind !== undefined && part.kind !== manifest.kind) {
    return { ok: false, message: `it is a ${String(part.kind)}, not a ${manifest.kind}` }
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
