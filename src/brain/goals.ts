import { Effect } from "effect"
import { toolJsonSchema } from "../computer/app"
import type { Thread } from "../memory/memory"
import { asRecord, asText } from "../shared/read"
import type { MemoryPort, ToolOutcome, ToolSpec } from "./ports"
import type { TickTool } from "./ports"

/**
 * Goals: the list I carry across ticks.
 *
 * A goal is a thread. I write my own goals - nobody hands me a purpose - and I
 * close them when they are done or when I give up on them. The tool is how a
 * turn edits the list that outlives it.
 */

export const GOALS_TOOL_NAME = "goals"

export const goalsTool: ToolSpec = {
  name: GOALS_TOOL_NAME,
  description:
    "Look at, add, complete or abandon the goals I carry across ticks. My goals are mine: I write them and I close them.",
  parameters: toolJsonSchema([
    {
      name: "action",
      type: "string",
      values: ["list", "add", "complete", "abandon"],
      description: "What to do; null means list.",
    },
    { name: "title", type: "string", description: "The goal's title: its id or its words when closing one." },
    { name: "summary", type: "string", description: "What the goal is about, when adding it." },
  ]),
}

/** The mind operations the goals tool needs: the thread list. */
export type GoalsMemoryPort = Pick<MemoryPort, "openLoops" | "openThread" | "updateThread">

/** Find an open goal by its id or by its title, ignoring case and outer space. */
export const findGoal = (memory: Pick<GoalsMemoryPort, "openLoops">, key: string): Thread | undefined => {
  const goals = memory.openLoops()
  const wanted = key.trim().toLowerCase()
  return goals.find((goal) => goal.id === key) ?? goals.find((goal) => goal.title.trim().toLowerCase() === wanted)
}

const asTextOrEmpty = (value: unknown): string => asText(value) ?? ""

/**
 * One goals-tool call, as the model sees its result.
 *
 * Anything malformed is refused with a reason instead of failing the tick, so
 * a confused call never costs me the turn.
 */
export const runGoalsTool = (memory: GoalsMemoryPort, input: unknown): ToolOutcome => {
  const record = asRecord(input) ?? {}
  const action = typeof record.action === "string" ? record.action : "list"
  const title = asTextOrEmpty(record.title)
  const summary = asTextOrEmpty(record.summary)

  switch (action) {
    case "list": {
      const goals = memory.openLoops()
      if (goals.length === 0) return { content: "I have no goals." }
      return {
        content: goals
          .map((goal) => `- ${goal.id} ${goal.title}${goal.summary.length > 0 ? ` - ${goal.summary}` : ""}`)
          .join("\n"),
      }
    }

    case "add": {
      if (title.length === 0) return { content: "A goal needs a title.", isError: true }
      const existing = findGoal(memory, title)
      if (existing !== undefined) return { content: `That is already a goal: ${existing.title} (${existing.id}).` }
      const goal = memory.openThread({ title, summary })
      return { content: `Added: ${goal.title} (${goal.id}).` }
    }

    case "complete":
    case "abandon": {
      if (title.length === 0) return { content: `Which goal should I ${action}?`, isError: true }
      const goal = findGoal(memory, title)
      if (goal === undefined) return { content: `There is no open goal "${title}".`, isError: true }
      memory.updateThread(goal.id, { status: action === "complete" ? "done" : "abandoned" })
      return { content: `${action === "complete" ? "Completed" : "Abandoned"}: ${goal.title}.` }
    }

    default:
      return { content: `There is no action "${action}": use list, add, complete or abandon.`, isError: true }
  }
}

/** The goals tool as one of a turn's tools. */
export const makeGoalsTool = (memory: GoalsMemoryPort): TickTool => ({
  spec: goalsTool,
  execute: (call) => Effect.sync(() => runGoalsTool(memory, call.input)),
})
