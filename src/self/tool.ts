import { Effect } from "effect"
import { toolJsonSchema } from "../computer/app"
import type { ToolOutcome, ToolSpec } from "../brain/ports"
import type { TickTool } from "../brain/ports"
import { asRecord, asText } from "../shared/read"
import { oneLine } from "../shared/text"
import type { SelfModel } from "./self-model"

/** The tool through which I read and rewrite my identity block. */
export const SELF_TOOL_NAME = "self"

/** How long one revision may be: working memory is bounded. */
export const MAX_SELF_TEXT = 4000

export const selfTool: ToolSpec = {
  name: SELF_TOOL_NAME,
  description:
    "Look at or rewrite who I am: read the current identity block, list every past version, or append a new one. Old versions are never erased.",
  parameters: toolJsonSchema([
    {
      name: "action",
      type: "string",
      values: ["read", "history", "revise"],
      description: "What to do; null means read.",
    },
    { name: "version", type: "number", description: "Which version to read." },
    { name: "text", type: "string", description: "The new identity block, when revising." },
  ]),
}

const snippet = (text: string, max = 100): string => oneLine(text, max)

/**
 * One self-tool call, as the model sees its result.
 *
 * Reading is always allowed; revising is append-only and validated here, so a
 * confused call is refused with a reason instead of failing the whole tick.
 */
export const runSelfTool = (self: SelfModel, input: unknown): ToolOutcome => {
  const record = asRecord(input) ?? {}
  const action = typeof record.action === "string" ? record.action : "read"

  switch (action) {
    case "read": {
      const version = typeof record.version === "number" ? record.version : undefined
      const found = version === undefined ? self.current() : self.read(version)
      if (found === null) {
        return version === undefined
          ? { content: "I have not written anything about myself yet." }
          : { content: `There is no version ${version}.`, isError: true }
      }
      return { content: `version ${found.version} (${found.createdAt})\n${found.text}` }
    }

    case "history": {
      const versions = self.versions()
      if (versions.length === 0) return { content: "I have not written anything about myself yet." }
      return {
        content: versions
          .map((version) => `v${version.version} ${version.createdAt} - ${snippet(version.text)}`)
          .join("\n"),
      }
    }

    case "revise": {
      const text = asText(record.text) ?? ""
      if (text.length === 0) {
        return { content: "A revision needs text: what I now believe about myself.", isError: true }
      }
      if (text.length > MAX_SELF_TEXT) {
        return { content: `A revision is at most ${MAX_SELF_TEXT} characters.`, isError: true }
      }
      const before = self.current()?.version ?? 0
      const revision = self.revise(text)
      return {
        content:
          revision.version > before
            ? `Revised myself to version ${revision.version}.`
            : `No change: version ${revision.version} already says that.`,
      }
    }

    default:
      return { content: `There is no action "${action}": use read, history or revise.`, isError: true }
  }
}

/** The self tool as one of a turn's tools. */
export const makeSelfTool = (self: SelfModel): TickTool => ({
  spec: selfTool,
  execute: (call) => Effect.sync(() => runSelfTool(self, call.input)),
})
