/**
 * How the Dark world (and individual rooms inside it) are configured from CLI
 * flags and environment variables.
 *
 * Pure argument/environment parsing on purpose: configuration is a function of
 * what was typed and the environment, testable without starting the world.
 */

export interface RoomOptions {
  readonly roomId: string
  readonly worldDir: string
  readonly dataDir: string
  /** How many rooms the world is made to hold. */
  readonly capacity: number
  /** Notes left for this run, queued in the room's durable inbox. */
  readonly notes?: readonly string[]
}

export type ParsedRoom =
  | { readonly kind: "room"; readonly options: RoomOptions }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }

export interface DarkOptions {
  readonly worldDir: string
  /** Explicit room ids to boot; empty means auto-discover `world/rooms/` (or create `room-01`). */
  readonly rooms: readonly string[]
  /** Optional explicit data dir (when booting a single room). */
  readonly dataDir?: string
  readonly capacity: number
  /** How many SubQ requests may be in flight across the whole world at once. */
  readonly maxConcurrentRequests: number
  readonly amazon: boolean
  readonly onlyAmazon: boolean
  readonly once: boolean
  readonly notes: readonly string[]
}

export type ParsedDark =
  | { readonly kind: "dark"; readonly options: DarkOptions }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string }

export interface ParseInput {
  /** Arguments after the runtime and the entrypoint. */
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
}

export const DEFAULT_ROOM_ID = "room-01"
export const DEFAULT_WORLD_DIR = "world"
export const DEFAULT_ROOM_CAPACITY = 100
/** Enough SubQ requests in flight to keep a world busy without a 429 storm. */
export const DEFAULT_MAX_CONCURRENT_REQUESTS = 32

/** A room id names directories, so it must be exactly one safe path segment. */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

export const isValidRoomId = (roomId: string): boolean =>
  roomId.length <= 64 && ROOM_ID_PATTERN.test(roomId)

/** The room's own directory inside the world unless overridden via `--data`. */
export const defaultDataDir = (roomId: string, worldDir = DEFAULT_WORLD_DIR): string =>
  `${worldDir}/rooms/${roomId}`

export const usage = `Dark - a sealed world where Vigil lives and grows

Usage: dark [options]

Options:
  --world <dir>        world directory (default: ${DEFAULT_WORLD_DIR}; env DARK_WORLD_DIR)
  --rooms <id,id,...>  rooms to boot (default: all in <world>/rooms/, or ${DEFAULT_ROOM_ID})
  --room <id>          boot one specific room (env DARK_ROOM_ID)
  --data <dir>         override data directory when booting one room (env DARK_DATA_DIR)
  --capacity <n>       how many rooms the world holds (default: ${DEFAULT_ROOM_CAPACITY}; env DARK_ROOM_CAPACITY)
  --max-concurrent-requests <n>
                       SubQ requests in flight across the world (default: ${DEFAULT_MAX_CONCURRENT_REQUESTS}; env DARK_MAX_CONCURRENT_REQUESTS)
  --amazon             run the Amazon fulfillment service (off by default)
  --only-amazon        run only the Amazon fulfillment service (no rooms)
  --once               with --only-amazon, process pending orders once and exit
  --note <text>        leave a note in the booted room inbox (repeatable)
  -h, --help           show this help

SIGINT/SIGTERM stop the world and every room gracefully.`

const takeValue = (args: readonly string[], index: number, option: string): string | { error: string } => {
  const value = args[index + 1]
  if (value === undefined || value.startsWith("--")) return { error: `option ${option} needs a value` }
  return value
}

export const parseDarkArgs = (input: ParseInput): ParsedDark => {
  let worldDir: string | undefined
  let dataDir: string | undefined
  let capacity: string | undefined
  let maxConcurrentRequests: string | undefined
  let amazon = false
  let onlyAmazon = false
  let once = false
  const rooms: string[] = []
  const notes: string[] = []

  for (let index = 0; index < input.args.length; index++) {
    const arg = input.args[index] as string
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1
    const option = equals === -1 ? arg : arg.slice(0, equals)
    const inline = equals === -1 ? undefined : arg.slice(equals + 1)

    if (option === "-h" || option === "--help") return { kind: "help" }
    if (option === "--amazon") {
      amazon = true
      continue
    }
    if (option === "--no-amazon") {
      amazon = false
      continue
    }
    if (option === "--only-amazon") {
      onlyAmazon = true
      amazon = true
      continue
    }
    if (option === "--once") {
      once = true
      continue
    }
    if (
      option !== "--room" &&
      option !== "--rooms" &&
      option !== "--world" &&
      option !== "--data" &&
      option !== "--capacity" &&
      option !== "--max-concurrent-requests" &&
      option !== "--note"
    ) {
      return { kind: "error", message: `unknown option: ${option}` }
    }

    const value = inline ?? takeValue(input.args, index, option)
    if (typeof value === "object") return { kind: "error", message: value.error }
    if (value === "") return { kind: "error", message: `option ${option} needs a value` }
    if (inline === undefined) index += 1

    if (option === "--room") rooms.push(value)
    else if (option === "--rooms") {
      for (const part of value.split(",")) {
        const trimmed = part.trim()
        if (trimmed.length === 0) return { kind: "error", message: `invalid room id: ${JSON.stringify(trimmed)}` }
        rooms.push(trimmed)
      }
    } else if (option === "--world") worldDir = value
    else if (option === "--data") dataDir = value
    else if (option === "--capacity") capacity = value
    else if (option === "--max-concurrent-requests") maxConcurrentRequests = value
    else notes.push(value)
  }

  if (rooms.length === 0 && input.env.DARK_ROOM_ID !== undefined && input.env.DARK_ROOM_ID !== "") {
    rooms.push(input.env.DARK_ROOM_ID)
  }

  const uniqueRooms = [...new Set(rooms)]
  for (const id of uniqueRooms) {
    if (!isValidRoomId(id)) {
      return { kind: "error", message: `invalid room id: ${JSON.stringify(id)} (one path segment: letters, digits, ".", "_", "-")` }
    }
  }

  const capacityText = capacity ?? input.env.DARK_ROOM_CAPACITY
  const held = capacityText === undefined ? DEFAULT_ROOM_CAPACITY : Number(capacityText)
  if (!Number.isSafeInteger(held) || held <= 0) {
    return { kind: "error", message: `invalid room capacity: ${JSON.stringify(capacityText)} (a positive whole number)` }
  }

  const concurrentText = maxConcurrentRequests ?? input.env.DARK_MAX_CONCURRENT_REQUESTS
  const inFlight = concurrentText === undefined ? DEFAULT_MAX_CONCURRENT_REQUESTS : Number(concurrentText)
  if (!Number.isSafeInteger(inFlight) || inFlight <= 0) {
    return {
      kind: "error",
      message: `invalid max concurrent requests: ${JSON.stringify(concurrentText)} (a positive whole number)`,
    }
  }

  const resolvedWorld = worldDir ?? input.env.DARK_WORLD_DIR ?? DEFAULT_WORLD_DIR
  const resolvedData = dataDir ?? input.env.DARK_DATA_DIR
  if (resolvedData !== undefined && uniqueRooms.length > 1) {
    return { kind: "error", message: "--data can only be used when booting a single room" }
  }

  return {
    kind: "dark",
    options: {
      worldDir: resolvedWorld,
      rooms: uniqueRooms,
      ...(resolvedData === undefined ? {} : { dataDir: resolvedData }),
      capacity: held,
      maxConcurrentRequests: inFlight,
      amazon,
      onlyAmazon,
      once,
      notes,
    },
  }
}

export const parseRoomArgs = (input: ParseInput): ParsedRoom => {
  const parsed = parseDarkArgs(input)
  if (parsed.kind !== "dark") return parsed
  const id = parsed.options.rooms[0] ?? DEFAULT_ROOM_ID
  return {
    kind: "room",
    options: {
      roomId: id,
      worldDir: parsed.options.worldDir,
      dataDir: parsed.options.dataDir ?? defaultDataDir(id, parsed.options.worldDir),
      capacity: parsed.options.capacity,
      notes: parsed.options.notes,
    },
  }
}
