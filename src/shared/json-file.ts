/**
 * JSON file helpers shared by every layer that persists small structured
 * files - order status, cancel requests, feedback: one write path, so a
 * reader never sees a half-written file.
 */

import { randomUUID } from "node:crypto"
import { renameSync, rmSync, writeFileSync } from "node:fs"

/** Write one JSON file atomically: the reader never sees a half-written file. */
export const writeJsonAtomic = (path: string, value: unknown): void => {
  // A unique temp name per write: concurrent writers to one path never share a temp file.
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
    renameSync(tmp, path)
  } catch (error) {
    rmSync(tmp, { force: true })
    throw error
  }
}
