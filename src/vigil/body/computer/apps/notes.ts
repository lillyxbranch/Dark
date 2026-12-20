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
 * them itself - there is no file system behind it - and bounds one note, its
 * title, how many there are and the whole store, so memory cannot grow without
 * limit. Listing pages, so a full store still fits one answer.
 */

export const MAX_NOTE_CHARS = 4_000
/** One note's title: a label, not a paragraph. */
export const MAX_TITLE_CHARS = 200
/** How many notes the store keeps. */
export const MAX_NOTES = 100
/**
 * The whole store, titles and text together. The store held 20k characters of
 * text alone before titles counted; at 100 notes of 200-character titles the
 * titles add 20k on top, so no store that fit before is refused now.
 */
export const MAX_TOTAL_CHARS = 40_000
/** Listing shows this many notes at a time. */
export const NOTES_PAGE_SIZE = 20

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

/** Durable notes store backed directly by SQLite's `computer_notes` table. */
export const storedNotes = (storage: {
  readonly readComputerNote: (title: string) => string | undefined
  readonly writeComputerNote: (title: string, text: string) => void
  readonly computerNoteTitles: () => readonly string[]
  readonly computerNotesLength: () => number
}): NotesStore => ({
  get: (title) => storage.readComputerNote(title),
  set: (title, text) => storage.writeComputerNote(title, text),
  titles: () => storage.computerNoteTitles(),
  totalLength: () => storage.computerNotesLength(),
})

export interface NotesOptions {
  readonly store?: NotesStore
}

/** What the store holds now: every title and every text. */
const usedChars = (store: NotesStore): number =>
  store.totalLength() + store.titles().reduce((total, title) => total + title.length, 0)

export const makeNotesApp = (options: NotesOptions = {}): App => {
  const store = options.store ?? inMemoryNotes()

  /**
   * Why a note cannot become `text`, or undefined if it can. A note that is
   * already kept is never refused for its title: the cap guards new titles
   * only, so notes from before it stay writable and readable.
   */
  const roomFor = (title: string, text: string): string | undefined => {
    const current = store.get(title)
    if (current === undefined) {
      if (title.length > MAX_TITLE_CHARS) return `A note's title holds at most ${MAX_TITLE_CHARS} characters.`
      if (store.titles().length >= MAX_NOTES) return `I keep at most ${MAX_NOTES} notes.`
    }
    if (text.length > MAX_NOTE_CHARS) return `One note holds at most ${MAX_NOTE_CHARS} characters.`
    const others = usedChars(store) - (current === undefined ? 0 : title.length + current.length)
    if (others + title.length + text.length > MAX_TOTAL_CHARS) {
      return `My notes hold at most ${MAX_TOTAL_CHARS} characters in all, titles included.`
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
        const refused = roomFor(title, text)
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
        const current = store.get(title)
        const joined =
          current === undefined || current.length === 0
            ? text
            : current.endsWith("\n") || text.startsWith("\n")
              ? `${current}${text}`
              : `${current}\n${text}`
        const refused = roomFor(title, joined)
        if (refused !== undefined) return refuse(refused)
        store.set(title, joined)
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
    description: "List the notes I keep, a page at a time.",
    fields: [
      {
        name: "cursor",
        type: "string",
        description: "The last title of the page before; the list continues after it.",
      },
    ],
    handler: (input) =>
      Effect.sync(() => {
        const cursor = textField(input, "cursor")
        const titles = store.titles()
        if (titles.length === 0) return ok("I keep no notes.")
        let start = 0
        if (cursor !== undefined) {
          const at = titles.indexOf(cursor)
          if (at === -1) return refuse(`There is no note called ${cursor} to continue after.`)
          start = at + 1
        }
        const page = titles.slice(start, start + NOTES_PAGE_SIZE)
        if (page.length === 0) return ok("That was the last of my notes.")
        const lines = page.map((title) => `- ${title} (${store.get(title)?.length ?? 0} characters)`)
        const last = page[page.length - 1]
        if (last !== undefined && start + page.length < titles.length) {
          lines.push(`More notes follow. Continue with cursor: ${last}`)
        }
        return ok(lines.join("\n"))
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
    capacity: () =>
      `notes: ${store.titles().length} of ${MAX_NOTES} kept, ${usedChars(store)} of ${MAX_TOTAL_CHARS} characters used`,
  }
}
