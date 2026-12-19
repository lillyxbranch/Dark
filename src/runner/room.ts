import { mkdirSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import type { RoomOptions } from "./options"

/**
 * Where one room's things live.
 *
 * The world is shared between rooms (its shelves are per room id); the data
 * directory is the room's own volume. OpenCode's data root is scoped inside it
 * too, so two rooms started from the same shell cannot contend over one
 * OpenCode database - they are separate lives.
 */
export interface RoomLayout {
  readonly id: string
  /** How many rooms the world is made to hold, as configured. */
  readonly capacity: number
  /** The world directory, absolute. */
  readonly world: string
  /** `world/orders/<id>`: what the room asks the world to build. */
  readonly orders: string
  /** `world/inventory/<id>`: what the world has delivered. */
  readonly inventory: string
  /** The room's data directory, absolute: its mind and OpenCode home. */
  readonly data: string
  /** The mind: one SQLite file. */
  readonly database: string
  /** `XDG_DATA_HOME` for OpenCode, scoped to the room. */
  readonly opencodeData: string
}

const absolute = (path: string, cwd: string): string => (isAbsolute(path) ? path : resolve(cwd, path))

export const roomLayout = (options: RoomOptions, cwd: string): RoomLayout => {
  const world = absolute(options.worldDir, cwd)
  const data = absolute(options.dataDir, cwd)
  return {
    id: options.roomId,
    capacity: options.capacity,
    world,
    orders: join(world, "orders", options.roomId),
    inventory: join(world, "inventory", options.roomId),
    data,
    database: join(data, "vigil.db"),
    opencodeData: join(data, "opencode", "data"),
  }
}

/**
 * Create the room's volumes before it boots: its shelves in the world, its data
 * directory, its mind's home and OpenCode's scoped data root. Idempotent - a
 * room may be started again over its own past.
 */
export const prepareRoom = (options: RoomOptions, cwd: string): RoomLayout => {
  const layout = roomLayout(options, cwd)
  for (const directory of [layout.orders, layout.inventory, layout.data, layout.opencodeData]) {
    mkdirSync(directory, { recursive: true })
  }
  return layout
}
