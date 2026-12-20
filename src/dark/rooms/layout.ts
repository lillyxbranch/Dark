import { mkdirSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { resolveInside } from "../../shared/path"
import type { RoomOptions } from "../cli/options"

/**
 * Where one room's things live.
 *
 * The world is shared between rooms (its shelves are per room id); the data
 * directory is the room's own volume, holding its mind and nothing shared -
 * two rooms started from the same shell are separate lives.
 */
export interface RoomLayout {
  readonly id: string
  /** How many rooms the world is made to hold, as configured. */
  readonly capacity: number
  /** The world directory, absolute. */
  readonly world: string
  /** `world/rooms/<id>`: this room's home directory in the world. */
  readonly roomDir: string
  /** `world/rooms/<id>/orders`: what the room asks the world to build. */
  readonly orders: string
  /** `world/rooms/<id>/inventory`: what the world has delivered. */
  readonly inventory: string
  /** The room's data directory, absolute (defaults to `roomDir`). */
  readonly data: string
  /** The mind: one SQLite file (`<data>/vigil.db`). */
  readonly database: string
  /** The room's structured log directory (`<data>/logs`). */
  readonly logs: string
}

const absolute = (path: string, cwd: string): string => (isAbsolute(path) ? path : resolve(cwd, path))

export const roomLayout = (options: RoomOptions, cwd: string): RoomLayout => {
  const world = absolute(options.worldDir, cwd)
  const roomDir = join(world, "rooms", options.roomId)
  const data = absolute(options.dataDir, cwd)
  return {
    id: options.roomId,
    capacity: options.capacity,
    world,
    roomDir,
    orders: join(roomDir, "orders"),
    inventory: join(roomDir, "inventory"),
    data,
    database: join(data, "vigil.db"),
    logs: join(data, "logs"),
  }
}

/**
 * Create the room's directories before it boots. Idempotent - a room may be
 * started again over its past.
 */
export const prepareRoom = (options: RoomOptions, cwd: string): RoomLayout => {
  const layout = roomLayout(options, cwd)
  for (const directory of [layout.roomDir, layout.orders, layout.inventory, layout.data, layout.logs]) {
    mkdirSync(directory, { recursive: true })
  }
  // The shelves must really live where the layout says. A symlinked orders or
  // inventory directory would quietly move the room's world outside its room.
  assertInside(layout.world, layout.roomDir)
  assertInside(layout.roomDir, layout.orders)
  assertInside(layout.roomDir, layout.inventory)
  assertInside(layout.data, layout.logs)
  return layout
}

const assertInside = (root: string, path: string): void => {
  if (resolveInside(root, path) === null) throw new Error(`${path} is not inside ${root}.`)
}
