/**
 * The bounded key-value store a part may hold through `dark/parts`.
 *
 * It lives apart from the AST sandbox because both the sandbox's runtime
 * guardrails and the SDK itself need it, and the SDK must not import the
 * sandbox (the sandbox reads the SDK's export surface).
 */

/** Hard ceiling on per-part persisted/in-memory state (bytes). */
export const PART_MAX_STATE_BYTES = 64 * 1024

/** Bounded key-value store a part can instantiate via `dark/parts`. */
export interface BoundedPartStore {
  readonly get: (key: string) => unknown
  readonly set: (key: string, value: unknown) => boolean
  readonly delete: (key: string) => void
  readonly keys: () => readonly string[]
  readonly bytes: () => number
}

export const createBoundedStore = (maxBytes = PART_MAX_STATE_BYTES): BoundedPartStore => {
  const data = new Map<string, string>()
  // The byte total is kept incrementally: every write costs the bytes it
  // changes, never a walk over what the store already holds.
  let usedBytes = 0
  return {
    get: (key) => {
      const raw = data.get(key)
      if (raw === undefined) return undefined
      try {
        return JSON.parse(raw) as unknown
      } catch {
        return undefined
      }
    },
    set: (key, value) => {
      let serialized: string
      try {
        serialized = JSON.stringify(value)
      } catch {
        return false
      }
      if (serialized === undefined) return false
      const prev = data.get(key)
      const keyBytes = Buffer.byteLength(key, "utf8")
      const nextUsed =
        usedBytes +
        Buffer.byteLength(serialized, "utf8") -
        (prev === undefined ? 0 : Buffer.byteLength(prev, "utf8")) +
        (prev === undefined ? keyBytes : 0)
      if (nextUsed > maxBytes) return false
      data.set(key, serialized)
      usedBytes = nextUsed
      return true
    },
    delete: (key) => {
      const prev = data.get(key)
      if (prev === undefined) return
      data.delete(key)
      usedBytes -= Buffer.byteLength(key, "utf8") + Buffer.byteLength(prev, "utf8")
    },
    keys: () => [...data.keys()],
    bytes: () => usedBytes,
  }
}
