import type { VigilEventInput } from "../../../dark/logging/event"
import { parseMemoryId, type Memory, type Note, type NoteKind } from "../memory/store/memory"

/**
 * The self-model: my identity block, revised append-only.
 *
 * It is stored as one versioned belief in semantic memory - the memory service
 * already keeps note history: a new note on the same subject closes the old
 * one's validity window and links it to its replacement. Nothing here ever
 * erases a version; the lineage is the whole record of who I have been.
 */

/** The subject under which my self-model beliefs live in semantic memory. */
export const SELF_SUBJECT = "myself"

export const SELF_NOTE_KIND: NoteKind = "concept"

/** One revision of the identity block, numbered from 1 in the order written. */
export interface SelfVersion {
  readonly version: number
  readonly text: string
  /** ISO timestamp of when this version became who I am. */
  readonly createdAt: string
}

export interface SelfModelOptions {
  readonly memory: Pick<Memory, "writeNote" | "rememberAbout">
  /** Called once for every version actually appended, with its number. */
  readonly onRevise?: (revision: SelfVersion) => void
}

export interface SelfModel {
  /** The latest version, or null before the first revision. */
  readonly current: () => SelfVersion | null
  /** Every version, newest first. */
  readonly versions: () => readonly SelfVersion[]
  /** One version by its number, or null if it was never written. */
  readonly read: (version: number) => SelfVersion | null
  /** Append a new version; never replaces an old one. */
  readonly revise: (text: string) => SelfVersion
}

/** The event vocabulary for the self: every revision is logged with its version. */
export const SELF_REVISED_EVENT = "vigil.self.revised"

export const selfRevisedEvent = (revision: SelfVersion): VigilEventInput => ({
  type: SELF_REVISED_EVENT,
  source: "vigil",
  data: { version: revision.version, text: revision.text, createdAt: revision.createdAt },
})

const rowId = (note: Note): number => parseMemoryId(note.id)?.rowId ?? 0

export const makeSelfModel = (options: SelfModelOptions): SelfModel => {
  const memory = options.memory

  /** The stored versions in the order they were written; index + 1 is the version. */
  const lineage = (): Note[] => {
    const about = memory.rememberAbout(SELF_SUBJECT)
    return [...about.current, ...about.history]
      .filter((note) => note.kind === SELF_NOTE_KIND)
      .sort((a, b) => rowId(a) - rowId(b))
  }

  const numbered = (): readonly (readonly [Note, SelfVersion])[] =>
    lineage().map((note, index) => [
      note,
      { version: index + 1, text: note.text, createdAt: note.validFrom },
    ])

  return {
    current: () => numbered().at(-1)?.[1] ?? null,

    versions: () =>
      numbered()
        .map(([, version]) => version)
        .reverse(),

    read: (version) => numbered().find(([, made]) => made.version === version)?.[1] ?? null,

    revise: (text) => {
      const trimmed = text.trim()
      if (trimmed.length === 0) throw new Error("A self-model revision cannot be empty.")
      const before = numbered().length
      const note = memory.writeNote({ kind: SELF_NOTE_KIND, subject: SELF_SUBJECT, text: trimmed })
      const after = numbered()
      const revision = after.find(([stored]) => stored.id === note.id)?.[1] ?? {
        version: after.length,
        text: note.text,
        createdAt: note.validFrom,
      }
      // Repeating the current text writes nothing: no new version to announce.
      if (after.length > before) options.onRevise?.(revision)
      return revision
    },
  }
}
