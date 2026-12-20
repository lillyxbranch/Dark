import {
  booleanField,
  contentField,
  numberField,
  ok,
  refuse,
  stringListField,
  textField,
  type Field,
  type ToolDefinition,
  type ToolResult,
} from "../computer/app"
import type { ActuatorPart, PromptSectionPart, SensePart } from "./loader"
import { PART_MAX_STATE_BYTES, createBoundedStore as makeStore, type BoundedPartStore } from "./sandbox"

/**
 * The safe SDK exposed to delivered Amazon parts under `import ... from "dark/parts"`.
 * Registered at runtime via Bun.plugin (`loader: "object"`) so dynamically imported
 * parts resolve cleanly under `bun run dark` and `bun test`.
 */

export const defineSense = (part: Omit<SensePart, "kind">): SensePart => ({
  kind: "sense",
  ...part,
})

export const defineActuator = (part: Omit<ActuatorPart, "kind">): ActuatorPart => ({
  kind: "actuator",
  ...part,
})

export const definePromptSection = (part: Omit<PromptSectionPart, "kind">): PromptSectionPart => ({
  kind: "prompt-section",
  ...part,
})

/**
 * A part's own key-value store. The quota is the host's, not the part's to
 * choose: whatever it asks for is clamped to the state ceiling.
 */
export const createBoundedStore = (maxBytes: number = PART_MAX_STATE_BYTES): BoundedPartStore =>
  makeStore(
    Number.isFinite(maxBytes) ? Math.max(0, Math.min(maxBytes, PART_MAX_STATE_BYTES)) : PART_MAX_STATE_BYTES,
  )

export { booleanField, contentField, numberField, ok, refuse, stringListField, textField }
export type { ActuatorPart, BoundedPartStore, Field, PromptSectionPart, SensePart, ToolDefinition, ToolResult }
