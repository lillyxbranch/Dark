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
import { createBoundedStore, type BoundedPartStore } from "./sandbox"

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

export { booleanField, contentField, createBoundedStore, numberField, ok, refuse, stringListField, textField }
export type { ActuatorPart, BoundedPartStore, Field, PromptSectionPart, SensePart, ToolDefinition, ToolResult }
