/**
 * How one room process is configured: its id and the two volumes it lives
 * between - the shared world and its own data directory.
 *
 * Pure argument/environment parsing on purpose: it runs before anything from
 * OpenCode is imported, because the room's OpenCode data root has to be in the
 * environment before those modules read it.
 */

export interface RoomOptions {
  readonly roomId: string
  readonly worldDir: string
  readonly dataDir: string
  /**
   * How many rooms the world is made to hold. A fact about the world's shape,
   * carried for the operator's own bookkeeping - one process never enforces
   * another room's existence.
   */
  readonly capacity: number
  /** Notes the operator left for this run, queued in the room's durable inbox. */
  readonly notes?: readonly string[]
}

export type ParsedRoom =
  | { readonly kind: "room"; readonly options: RoomOptions }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }

export interface ParseInput {
  /** Arguments after the runtime and the entrypoint. */
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
}

export const DEFAULT_ROOM_ID = "room-01"
export const DEFAULT_WORLD_DIR = "world"
/** How many rooms the world holds unless the operator says otherwise. */
export const DEFAULT_ROOM_CAPACITY = 100

/** The room id names directories, so it must be exactly one safe path segment. */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const isValidRoomId = (roomId: string): boolean =>
  roomId.length <= 64 && ROOM_ID_PATTERN.test(roomId)

/** The room's own volume: one directory per room id unless told otherwise. */
export const defaultDataDir = (roomId: string): string => `data/${roomId}`

export const usage = `Vigil - one room of the Dark world

Usage: vigil [options]

Options:
  --room <id>     room id (default: ${DEFAULT_ROOM_ID}; env DARK_ROOM_ID)
  --world <dir>   world directory (default: ${DEFAULT_WORLD_DIR}; env DARK_WORLD_DIR)
  --data <dir>    room data directory (default: data/<id>; env DARK_DATA_DIR)
  --capacity <n>  how many rooms the world holds (default: ${DEFAULT_ROOM_CAPACITY}; env DARK_ROOM_CAPACITY)
  --note <text>   leave a note for Vigil in its inbox (repeatable)
  -h, --help      show this help

Each room is its own process with its own id and data volume; rooms may share
the world directory. SIGINT/SIGTERM stop the room gracefully.`

const takeValue = (args: readonly string[], index: number, option: string): string | { error: string } => {
  const value = args[index + 1]
  if (value === undefined || value.startsWith("--")) return { error: `option ${option} needs a value` }
  return value
}

export const parseRoomArgs = (input: ParseInput): ParsedRoom => {
  let roomId: string | undefined
  let worldDir: string | undefined
  let dataDir: string | undefined
  let capacity: string | undefined
  const notes: string[] = []

  for (let index = 0; index < input.args.length; index++) {
    const arg = input.args[index] as string
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1
    const option = equals === -1 ? arg : arg.slice(0, equals)
    const inline = equals === -1 ? undefined : arg.slice(equals + 1)

    if (option === "-h" || option === "--help") return { kind: "help" }
    if (
      option !== "--room" &&
      option !== "--world" &&
      option !== "--data" &&
      option !== "--capacity" &&
      option !== "--note"
    ) {
      return { kind: "error", message: `unknown option: ${option}` }
    }

    const value = inline ?? takeValue(input.args, index, option)
    if (typeof value === "object") return { kind: "error", message: value.error }
    if (value === "") return { kind: "error", message: `option ${option} needs a value` }
    if (inline === undefined) index += 1

    if (option === "--room") roomId = value
    else if (option === "--world") worldDir = value
    else if (option === "--data") dataDir = value
    else if (option === "--capacity") capacity = value
    else notes.push(value)
  }

  const id = roomId ?? input.env.DARK_ROOM_ID ?? DEFAULT_ROOM_ID
  if (!isValidRoomId(id)) {
    return { kind: "error", message: `invalid room id: ${JSON.stringify(id)} (one path segment: letters, digits, ".", "_", "-")` }
  }

  const capacityText = capacity ?? input.env.DARK_ROOM_CAPACITY
  const held = capacityText === undefined ? DEFAULT_ROOM_CAPACITY : Number(capacityText)
  if (!Number.isSafeInteger(held) || held <= 0) {
    return { kind: "error", message: `invalid room capacity: ${JSON.stringify(capacityText)} (a positive whole number)` }
  }

  return {
    kind: "room",
    options: {
      roomId: id,
      worldDir: worldDir ?? input.env.DARK_WORLD_DIR ?? DEFAULT_WORLD_DIR,
      dataDir: dataDir ?? input.env.DARK_DATA_DIR ?? defaultDataDir(id),
      capacity: held,
      notes,
    },
  }
}
