import { Effect } from "effect"
import { asRecord, asText } from "../shared/read"
import type { MemoryPort, ToolOutcome, ToolSpec } from "./ports"
import type { TickTool } from "./ports"

/**
 * The journal, readable by date.
 *
 * Every tick writes its episode into a day; this tool is how a later tick asks
 * what a day held - the page sleep wrote for it, and the episodes themselves -
 * so "I have to do this on that day" can actually be looked up.
 */

export const JOURNAL_TOOL_NAME = "journal"

/** How many episodes one reading lists: the day page carries the rest. */
export const MAX_EPISODES_READ = 50

export const journalTool: ToolSpec = {
  name: JOURNAL_TOOL_NAME,
  description:
    "Read my journal by date: the page written for that day and the episodes it holds. The date is YYYY-MM-DD.",
  parameters: {
    type: "object",
    properties: {
      date: { type: "string", description: "The day to read, YYYY-MM-DD." },
    },
    required: ["date"],
    additionalProperties: false,
  },
}

/** The mind operations reading the journal needs. */
export type JournalMemoryPort = Pick<MemoryPort, "dayPage" | "episodesOfDay">

const DATE = /^\d{4}-\d{2}-\d{2}$/

/** One journal reading, as the model sees it. */
export const runJournalTool = (memory: JournalMemoryPort, input: unknown): ToolOutcome => {
  const record = asRecord(input) ?? {}
  const date = asText(record.date) ?? asText(record.day)
  if (date === undefined) return { content: "I need a date to read, as YYYY-MM-DD.", isError: true }
  if (!DATE.test(date)) return { content: `"${date}" is not a date: use YYYY-MM-DD.`, isError: true }

  const page = memory.dayPage(date)
  const episodes = memory.episodesOfDay(date)
  if (page === null && episodes.length === 0) return { content: `Nothing is written for ${date}.` }

  const lines: string[] = [`## ${date}`]
  if (page?.page !== null && page?.page !== undefined) lines.push(page.page)
  else lines.push("No page for this day yet.")
  if (episodes.length > 0) {
    lines.push(
      `Episodes (${episodes.length}):`,
      ...episodes
        .slice(-MAX_EPISODES_READ)
        .map((episode) => `- [${episode.kind}] ${episode.gist ?? episode.summary}`),
    )
  }
  return { content: lines.join("\n") }
}

/** The journal tool as one of a turn's tools. */
export const makeJournalTool = (memory: JournalMemoryPort): TickTool => ({
  spec: journalTool,
  execute: (call) => Effect.sync(() => runJournalTool(memory, call.input)),
})
