import { Effect } from "effect"
import {
  describeApp,
  ok,
  refuse,
  contentField,
  textField,
  type App,
  type ToolDefinition,
} from "../app"

/**
 * Notes: what I choose to keep.
 *
 * A note is a titled text I can write, append to, read and list. The app holds
 * them itself - there is no file system behind it - and bounds both one note
 * and the whole store, so memory cannot grow without limit.
 */

export const MAX_NOTE_CHARS = 4_000
export const MAX_TOTAL_CHARS = 20_000

export interface NotesStore {
  readonly get: (title: string) => string | undefined
  readonly set: (title: string, text: string) => void
  readonly titles: () => readonly string[]
  readonly totalLength: () => number
}

/** The store a room starts with: empty, in its own memory. */
export const inMemoryNotes = (): NotesStore => {
  const notes = new Map<string, string>()
  return {
    get: (title) => notes.get(title),
    set: (title, text) => {
      notes.set(title, text)
    },
    titles: () => [...notes.keys()],
    totalLength: () => [...notes.values()].reduce((total, text) => total + text.length, 0),
  }
}

export const NOTES_STATE_KEY = "computer.notes"

/** Durable notes store backed by the room's SQLite `harness_state` table. */
export const storedNotes = (state: {
  readonly readState: (key: string) => string | null
  readonly writeState: (key: string, value: string) => void
}): NotesStore => {
  const load = (): Map<string, string> => {
    const raw = state.readState(NOTES_STATE_KEY)
    if (raw === null) return new Map()
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map()
      const entries = Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string")
      return new Map(entries)
    } catch {
      return new Map()
    }
  }
  const save = (notes: Map<string, string>): void => {
    state.writeState(NOTES_STATE_KEY, JSON.stringify(Object.fromEntries(notes.entries())))
  }
  return {
    get: (title) => load().get(title),
    set: (title, text) => {
      const notes = load()
      notes.set(title, text)
      save(notes)
    },
    titles: () => [...load().keys()],
    totalLength: () => [...load().values()].reduce((total, text) => total + text.length, 0),
  }
}

export interface NotesOptions {
  readonly store?: NotesStore
}

export const makeNotesApp = (options: NotesOptions = {}): App => {
  const store = options.store ?? inMemoryNotes()

  /** Room for this note and the whole store, or why it cannot grow. */
  const roomFor = (title: string, addition: number): string | undefined => {
    const current = store.get(title)?.length ?? 0
    if (current + addition > MAX_NOTE_CHARS) return `One note holds at most ${MAX_NOTE_CHARS} characters.`
    if (store.totalLength() + addition > MAX_TOTAL_CHARS) {
      return `My notes hold at most ${MAX_TOTAL_CHARS} characters in all.`
    }
    return undefined
  }

  const write: ToolDefinition = {
    name: "notes.write",
    description: "Write a note, replacing what it held before.",
    fields: [
      { name: "title", type: "string", description: "What the note is called.", required: true },
      { name: "text", type: "string", description: "What it says.", required: true },
    ],
    handler: (input) =>
      Effect.sync(() => {
        const title = textField(input, "title")
        const text = contentField(input, "text")
        if (title === undefined) return refuse("I need a title for the note.")
        if (text === undefined) return refuse("I need something to write.")
        const refused = roomFor(title, text.length - (store.get(title)?.length ?? 0))
        if (refused !== undefined) return refuse(refused)
        store.set(title, text)
        return ok(`I wrote it down: ${title}.`)
      }),
  }

  const append: ToolDefinition = {
    name: "notes.append",
    description: "Add to the end of a note, keeping what was there.",
    fields: [
      { name: "title", type: "string", description: "Which note.", required: true },
      { name: "text", type: "string", description: "What to add.", required: true },
    ],
    handler: (input) =>
      Effect.sync(() => {
        const title = textField(input, "title")
        const text = contentField(input, "text")
        if (title === undefined) return refuse("I need a title for the note.")
        if (text === undefined) return refuse("I need something to add.")
        const refused = roomFor(title, text.length)
        if (refused !== undefined) return refuse(refused)
        const current = store.get(title)
        store.set(title, current === undefined ? text : `${current}${text}`)
        return ok(`I added it to ${title}.`)
      }),
  }

  const read: ToolDefinition = {
    name: "notes.read",
    description: "Read one note back.",
    fields: [{ name: "title", type: "string", description: "Which note.", required: true }],
    handler: (input) =>
      Effect.sync(() => {
        const title = textField(input, "title")
        if (title === undefined) return refuse("I need a title to read.")
        const text = store.get(title)
        return text === undefined ? refuse(`There is no note called ${title}.`) : ok(text)
      }),
  }

  const list: ToolDefinition = {
    name: "notes.list",
    description: "List every note I keep.",
    handler: () =>
      Effect.sync(() => {
        const titles = store.titles()
        if (titles.length === 0) return ok("I keep no notes.")
        return ok(titles.map((title) => `- ${title} (${store.get(title)?.length ?? 0} characters)`).join("\n"))
      }),
  }

  const help: ToolDefinition = {
    name: "notes.help",
    description: "What notes can do.",
    handler: () => Effect.sync(() => ok(describeApp({ name: "notes", summary: "what I keep", tools: [write, append, read, list, help] }))),
  }

  return {
    name: "notes",
    summary: "what I keep on paper",
    tools: [write, append, read, list, help],
    capacity: () => `notes: ${store.totalLength()} of ${MAX_TOTAL_CHARS} characters used`,
  }
}
