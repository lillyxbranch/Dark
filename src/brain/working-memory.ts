import type { DayPage, RecallHit, Thread } from "../memory/memory"
import type { Computer } from "../computer/computer"
import { DRIVE_NAMES, type DriveLevels, type DriveName, type IdentityCard } from "../self/identity"
import type { SelfVersion } from "../self/self-model"
import type { Attention } from "./attention"
import { feelDrive } from "./drives"
import { lostTime, type Moment } from "./moment"
import type { MemoryPort } from "./ports"

/** How much of each memory layer one moment may carry: working memory is bounded. */
export const MAX_THREADS = 10
export const MAX_RECALLS = 5
export const MAX_INBOX = 20

/** Everything a tick wakes up already perceiving, gathered from the mind and the world. */
export interface WorkingMemory {
  readonly identity: IdentityCard
  /** The latest revision of my identity block, if I have ever revised myself. */
  readonly selfModel: SelfVersion | null
  readonly drives: DriveLevels
  readonly moment: Moment
  readonly threads: readonly Thread[]
  readonly dayPage: DayPage | null
  readonly recalls: readonly RecallHit[]
  readonly inbox: readonly string[]
  /** What attached parts added to the moment, rendered in their order. */
  readonly sections: readonly string[]
  /** What I am attending to, and every goal ranked by how alive it is. */
  readonly attention: Attention | null
  /** The computer section, rendered from what has been discovered; absent in a world without one. */
  readonly computer?: string
}

/** One attached part's contribution to working memory. */
export interface WorkingSection {
  readonly key: string
  readonly order: number
  readonly render: (state: {
    readonly moment: Moment
    readonly drives: DriveLevels
    readonly inbox: readonly string[]
  }) => string
}

export interface AssembleInput {
  readonly identity: IdentityCard
  readonly drives: DriveLevels
  readonly moment: Moment
  readonly memory: Pick<MemoryPort, "openLoops" | "dayPage" | "recall">
  /** The current self-model version, pinned ahead of everything else. */
  readonly selfModel?: SelfVersion | null
  readonly inbox?: readonly string[]
  /** What to search memory with; inbox text is cued automatically. */
  readonly cues?: readonly string[]
  /** The room's computer, if it has one. */
  readonly computer?: Computer
  /** Attached prompt-section parts, rendered after the day's page. */
  readonly sections?: readonly WorkingSection[]
  /** Attention's settlement for this tick: focus, ranked goals and any interruption. */
  readonly attention?: Attention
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
  const inbox = input.inbox ?? []
  const sections = [...(input.sections ?? [])]
    .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
    .map((section) => section.render({ moment: input.moment, drives: input.drives, inbox }).trim())
    .filter((text) => text.length > 0)
  return {
    identity: input.identity,
    selfModel: input.selfModel ?? null,
    drives: input.drives,
    moment: input.moment,
    threads: input.memory.openLoops().slice(0, MAX_THREADS),
    dayPage: input.memory.dayPage(input.moment.day),
    recalls: [...recalled.values()].slice(0, MAX_RECALLS),
    inbox: inbox.slice(0, MAX_INBOX),
    sections,
    attention: input.attention ?? null,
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
  DRIVE_NAMES.map((name) => `${name} ${drives[name].toFixed(2)} (${feelDrive(drives[name])})`).join(" · ")

/** The need that is loudest right now; ties go to the first drive named. */
const loudestDrive = (drives: DriveLevels): DriveName =>
  DRIVE_NAMES.reduce((loudest, name) => (drives[name] > drives[loudest] ? name : loudest), DRIVE_NAMES[0])

/** The attending lines: what cut in, and what holds me now. */
const attentionLines = (attention: Attention | null): readonly string[] => {
  if (attention === null) return ["Nothing yet."]
  const lines: string[] = []
  if (attention.interruption !== null) {
    lines.push(`"${attention.interruption.input}" cut in.`)
    if (attention.interruption.goal === null) lines.push("It is not about anything I carry.")
  }
  if (attention.focus !== null) {
    lines.push(
      attention.focus.summary.length > 0
        ? `${attention.focus.title} - ${attention.focus.summary}`
        : attention.focus.title,
    )
  } else if (attention.interruption === null) {
    lines.push("Nothing yet.")
  }
  return lines
}

/**
 * Working memory as it is injected before a model call: first person, lived
 * experience, no mention of sessions, context or tokens.
 */
export const renderWorkingMemory = (working: WorkingMemory): string => {
  const { moment } = working
  const lost = lostTime(moment)
  const scoreOf = (id: string): number | undefined =>
    working.attention?.ranked.find((goal) => goal.thread.id === id)?.score
  const openLoops =
    working.threads.length === 0
      ? ["Nothing is open."]
      : working.threads.map((thread) => {
          const score = scoreOf(thread.id)
          return `- ${thread.title}${score === undefined ? "" : ` (${score.toFixed(2)})`}${
            thread.summary.length > 0 ? ` - ${thread.summary}` : ""
          }`
        })
  const lines: string[] = [
    `I am ${working.identity.name} - ${working.identity.nature}.`,
    ...(working.selfModel === null ? [] : ["", "## Who I am", working.selfModel.text]),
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
    "## How I feel right now",
    driveLine(working.drives),
    `What pulls at me most: ${loudestDrive(working.drives)}.`,
    "",
    "## What I am attending to",
    ...attentionLines(working.attention),
    "",
    "## Open loops",
    ...openLoops,
    "",
    "## Today",
    working.dayPage?.page ?? "No page for today yet.",
    ...working.sections.flatMap((section) => ["", section]),
  )

  if (working.recalls.length > 0) {
    lines.push("", "## What comes to mind", ...working.recalls.map((hit) => `- ${hit.text}`))
  }
  if (working.inbox.length > 0) {
    lines.push("", "## In front of me", ...working.inbox.map((item) => `- ${item}`))
  }
  return lines.join("\n")
}
