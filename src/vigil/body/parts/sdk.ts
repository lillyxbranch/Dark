import {
  booleanField,
  contentField,
  numberField,
  ok,
  refuse,
  stringListField,
  textField,
  type Field,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "../computer/app"
import type { Effect } from "effect"
import type { ActuatorPart, PromptSectionPart, SensePart } from "./loader"
import { PART_MAX_STATE_BYTES, createBoundedStore as makeStore, type BoundedPartStore } from "./sandbox"

/**
 * The safe SDK exposed to delivered Amazon parts under `import ... from "dark/parts"`.
 * Registered at runtime via Bun.plugin (`loader: "object"`) so dynamically imported
 * parts resolve cleanly under `bun run dark` and `bun test`.
 *
 * SDK v2 is capability-only: constructors and pure helpers, every one frozen.
 * A part describes what it is; it never gets a handle to run, fork or schedule
 * anything. The host owns all execution.
 */

/** What a part's tool handler may hand back: a result, a promise of one, or an Effect. */
export type PartHandlerResult = ToolResult | Promise<ToolResult> | Effect.Effect<ToolResult>

/** One tool a part brings: the same shape as a built-in, with a looser handler. */
export interface PartTool extends Omit<ToolDefinition, "handler"> {
  readonly handler: (input: unknown, context: ToolContext) => PartHandlerResult
}

/** What a part declares as an actuator before the SDK gives it its kind. */
export interface PartActuator {
  readonly name: string
  readonly tools: readonly PartTool[]
}

export const defineSense = Object.freeze(
  (part: Omit<SensePart, "kind">): SensePart => ({
    kind: "sense",
    ...part,
  }),
)

export const defineActuator = Object.freeze(
  (part: PartActuator): ActuatorPart => ({
    kind: "actuator",
    name: part.name,
    tools: part.tools.map((tool) => ({
      ...tool,
      // The host adapts plain values and promises; the world's own tools keep the strict Effect face.
      handler: tool.handler as ToolDefinition["handler"],
    })),
  }),
)

export const definePromptSection = Object.freeze(
  (part: Omit<PromptSectionPart, "kind">): PromptSectionPart => ({
    kind: "prompt-section",
    ...part,
  }),
)

/**
 * A part's own key-value store. The quota is the host's, not the part's to
 * choose: whatever it asks for is clamped to the state ceiling.
 */
const createBoundedStore = (maxBytes: number = PART_MAX_STATE_BYTES): BoundedPartStore =>
  makeStore(
    Number.isFinite(maxBytes) ? Math.max(0, Math.min(maxBytes, PART_MAX_STATE_BYTES)) : PART_MAX_STATE_BYTES,
  )

const frozenBooleanField = Object.freeze(booleanField)
const frozenContentField = Object.freeze(contentField)
const frozenCreateBoundedStore = Object.freeze(createBoundedStore)
const frozenNumberField = Object.freeze(numberField)
const frozenOk = Object.freeze(ok)
const frozenRefuse = Object.freeze(refuse)
const frozenStringListField = Object.freeze(stringListField)
const frozenTextField = Object.freeze(textField)

export {
  frozenBooleanField as booleanField,
  frozenContentField as contentField,
  frozenCreateBoundedStore as createBoundedStore,
  frozenNumberField as numberField,
  frozenOk as ok,
  frozenRefuse as refuse,
  frozenStringListField as stringListField,
  frozenTextField as textField,
}
export type { BoundedPartStore, Field, ToolDefinition, ToolResult }
export type { ActuatorPart, PromptSectionPart, SensePart }
