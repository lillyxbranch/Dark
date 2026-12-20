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

/**
 * The safe harness SDK exposed to delivered Amazon parts under `import ... from "dark/parts"`.
 * Registered at runtime via Bun.plugin (`loader: "object"`) so it works identically
 * under `bun run vigil`, `bun test`, and standalone compiled binaries.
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

export { booleanField, contentField, numberField, ok, refuse, stringListField, textField }
export type { ActuatorPart, Field, PromptSectionPart, SensePart, ToolDefinition, ToolResult }
