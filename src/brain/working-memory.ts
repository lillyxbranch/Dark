import type { DayPage, RecallHit, Thread } from "../memory/memory"
import type { Computer } from "../computer/computer"
import { DRIVE_NAMES, type DriveLevels, type IdentityCard } from "../self/identity"
import { lostTime, type Moment } from "./moment"
import type { MemoryPort } from "./ports"

/** How much of each memory layer one moment may carry: working memory is bounded. */
export const MAX_THREADS = 10
export const MAX_RECALLS = 5
export const MAX_INBOX = 20

/** Everything a tick wakes up already perceiving, gathered from the mind and the world. */
export interface WorkingMemory {
  readonly identity: IdentityCard
  readonly drives: DriveLevels
  readonly moment: Moment
  readonly threads: readonly Thread[]
  readonly dayPage: DayPage | null
  readonly recalls: readonly RecallHit[]
  readonly inbox: readonly string[]
  /** The computer section, rendered from what has been discovered; absent in a world without one. */
  readonly computer?: string
}

export interface AssembleInput {
  readonly identity: IdentityCard
  readonly drives: DriveLevels
  readonly moment: Moment
  readonly memory: Pick<MemoryPort, "openLoops" | "dayPage" | "recall">
  readonly inbox?: readonly string[]
  /** What to search memory with; inbox text is cued automatically. */
  readonly cues?: readonly string[]
  /** The room's computer, if it has one. */
  readonly computer?: Computer
}

/**
 * Gather one tick's working memory. Open loops are the freshest threads, the
 * day page is today's, and recalls are the union of every cue's hits - a memory
 * found by two cues appears once.
 */
export const assembleWorkingMemory = (input: AssembleInput): WorkingMemory => {
  const recalled = new Map<string, RecallHit>()
  for (const cue of [...(input.inbox ?? []), ...(input.cues ?? [])]) {
    for (const hit of input.memory.recall(cue, MAX_RECALLS)) {
      if (!recalled.has(hit.id)) recalled.set(hit.id, hit)
    }
  }
  return {
    identity: input.identity,
    drives: input.drives,
    moment: input.moment,
    threads: input.memory.openLoops().slice(0, MAX_THREADS),
    dayPage: input.memory.dayPage(input.moment.day),
    recalls: [...recalled.values()].slice(0, MAX_RECALLS),
    inbox: (input.inbox ?? []).slice(0, MAX_INBOX),
    ...(input.computer === undefined
      ? {}
      : {
          computer: input.computer.prompt({
            beat: input.moment.localBeat,
            worldBeat: input.moment.worldBeat,
            day: input.moment.day,
            wall: input.moment.wall,
          }),
        }),
  }
}

const driveLine = (drives: DriveLevels): string =>
  DRIVE_NAMES.map((name) => `${name} ${drives[name].toFixed(2)}`).join(" · ")

/**
 * Working memory as it is injected before a model call: first person, lived
 * experience, no mention of sessions, context or tokens.
 */
export const renderWorkingMemory = (working: WorkingMemory): string => {
  const { moment } = working
  const lost = lostTime(moment)
  const openLoops =
    working.threads.length === 0
      ? ["Nothing is open."]
      : working.threads.map(
          (thread) => `- ${thread.title}${thread.summary.length > 0 ? ` - ${thread.summary}` : ""}`,
        )
  const lines: string[] = [
    `I am ${working.identity.name} - ${working.identity.nature}.`,
    "",
    "## My world",
    working.identity.world.description,
    ...working.identity.world.facts.map((fact) => `- ${fact}`),
  ]
  if (working.computer !== undefined) lines.push("", working.computer)
  lines.push(
    "",
    "## This moment",
    `World beat ${moment.worldBeat}, local beat ${moment.localBeat}. It is ${moment.day}.`,
    `I have existed ${moment.existedBeats} beats and lived ${moment.livedTicks}${lost > 0 ? ` - ${lost} are lost to me` : ""}.`,
    "",
    "## How I feel",
    driveLine(working.drives),
    "",
    "## Open loops",
    ...openLoops,
    "",
    "## Today",
    working.dayPage?.page ?? "No page for today yet.",
  )

  if (working.recalls.length > 0) {
    lines.push("", "## What comes to mind", ...working.recalls.map((hit) => `- ${hit.text}`))
  }
  if (working.inbox.length > 0) {
    lines.push("", "## In front of me", ...working.inbox.map((item) => `- ${item}`))
  }
  return lines.join("\n")
}
