import { realpathSync } from "node:fs"
import { basename, dirname, join, resolve, sep } from "node:path"

/**
 * One safe path segment: a part id, an order id's body, a room id.
 *
 * Ids become file and directory names, so they are kept to a short
 * alphanumeric shape - no dots, no slashes, no leading punctuation - and are
 * checked before every join rather than trusting whoever handed them over.
 */
export const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export const safeSegment = (value: string): boolean => SAFE_SEGMENT.test(value)

/** Order ids are `ord_` followed by one safe segment. */
export const ORDER_ID_PREFIX = "ord_"

export const safeOrderId = (value: string): boolean =>
  value.startsWith(ORDER_ID_PREFIX) && safeSegment(value.slice(ORDER_ID_PREFIX.length))

/**
 * The real path of `path`: symlinks in every existing component are resolved
 * and a tail that does not exist yet is appended unchanged. `null` only when no
 * component can be resolved at all.
 */
export const realTarget = (path: string): string | null => {
  let current = resolve(path)
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(current)
      // tail was collected leaf-first; join wants it root-first.
      return tail.length === 0 ? real : join(real, ...tail.reverse())
    } catch {
      const parent = dirname(current)
      if (parent === current) return null
      tail.push(basename(current))
      current = parent
    }
  }
}

/**
 * Resolve `path` and prove it lies strictly inside `root`, both after symlinks
 * are resolved. Returns the resolved path, or `null` when it escapes.
 */
export const resolveInside = (root: string, path: string): string | null => {
  const base = realTarget(root)
  const target = realTarget(path)
  if (base === null || target === null) return null
  return target.startsWith(base + sep) ? target : null
}
