import { Effect } from "effect"
import { refuse, type ToolDefinition, type ToolResult } from "../computer/app"
import type { Part } from "./loader"

/**
 * Defense-in-depth sandbox for delivered parts.
 *
 * Every part must be a single self-contained TypeScript file importing only
 * `"dark/parts"` (and optionally `"effect"`). Static checks run before any
 * module is ever evaluated, and runtime wrappers bound execution time, output
 * size, queue memory, and consecutive faults (auto-quarantine).
 */

export const PART_IMPORT_ALLOWLIST: readonly string[] = ["dark/parts", "effect"]

/** Hard ceiling on a single part file's source size. */
export const MAX_PART_SOURCE_BYTES = 24 * 1024

/** Hard ceiling on a single tool invocation's wall-clock runtime. */
export const PART_CALL_TIMEOUT_MS = 3_000

/** Hard ceiling on any single tool result or sense emission (bytes). */
export const PART_MAX_OUTPUT_BYTES = 4 * 1024

/** Hard ceiling on per-part persisted/in-memory state (bytes). */
export const PART_MAX_STATE_BYTES = 64 * 1024

/** Bounded sense queue size so a noisy sense can never OOM the world. */
export const PART_SENSE_QUEUE_CAPACITY = 32

/** Consecutive faults before a part is automatically detached. */
export const PART_QUARANTINE_THRESHOLD = 3

/**
 * Globals and escape primitives banned in part source code.
 * Checked on code tokens outside comments, string literals, and `.property` access.
 */
export const PART_BANNED_IDENTIFIERS: readonly string[] = [
  "Bun",
  "Deno",
  "process",
  "globalThis",
  "global",
  "window",
  "self",
  "eval",
  "Function",
  "fetch",
  "WebSocket",
  "Worker",
  "SharedArrayBuffer",
  "Atomics",
  "Reflect",
  "Proxy",
  "require",
  "setInterval",
  "setTimeout",
  "__dirname",
  "__filename",
]

/** The module specifiers a source imports, read by Bun's own parser. */
export const importSpecifiersOf = (source: string): readonly string[] => {
  const scanned = new Bun.Transpiler({ loader: "ts" }).scan(source)
  return scanned.imports.map((entry) => entry.path)
}

export interface SourceCheck {
  readonly ok: boolean
  /** Technical reason for internal logs & Amazon self-repair; never shown to Vigil. */
  readonly reason: string
}

export type ImportCheck = SourceCheck

/**
 * Strip comments and string/template literal contents so static identifier
 * checks inspect only executable code tokens without false positives on docs
 * or tool descriptions.
 */
const stripCommentsAndStrings = (source: string): string => {
  let out = ""
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]!
    const next = source[i + 1]
    // Line comment
    if (ch === "/" && next === "/") {
      i += 2
      while (i < n && source[i] !== "\n") i++
      continue
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++
      i += 2
      out += " "
      continue
    }
    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch
      i++
      out += " "
      while (i < n) {
        if (source[i] === "\\") {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    // Template literal (preserve `${...}` expressions as code, strip static text)
    if (ch === "`") {
      i++
      out += " "
      while (i < n) {
        if (source[i] === "\\") {
          i += 2
          continue
        }
        if (source[i] === "`") {
          i++
          break
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          i += 2
          out += " "
          let depth = 1
          while (i < n && depth > 0) {
            if (source[i] === "{") depth++
            else if (source[i] === "}") depth--
            if (depth > 0) out += source[i]
            i++
          }
          out += " "
          continue
        }
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Full static validation of a single self-contained `.ts` part file:
 * size limit, valid TypeScript syntax, strict import allowlist (no relative
 * files), no dynamic `import()`, no banned globals/escape hatches, and no
 * trivial unbounded loops.
 */
export const checkPartSource = (source: string): SourceCheck => {
  const bytes = Buffer.byteLength(source, "utf8")
  if (bytes === 0) return { ok: false, reason: "source is empty" }
  if (bytes > MAX_PART_SOURCE_BYTES) {
    return { ok: false, reason: `source exceeds ${MAX_PART_SOURCE_BYTES} bytes (${bytes} bytes)` }
  }

  let specifiers: readonly string[]
  try {
    specifiers = importSpecifiersOf(source)
  } catch {
    return { ok: false, reason: "source is not valid TypeScript" }
  }

  for (const specifier of specifiers) {
    if (PART_IMPORT_ALLOWLIST.includes(specifier)) continue
    if (specifier.startsWith(".")) {
      return { ok: false, reason: `relative import "${specifier}" is not allowed; parts must be a single self-contained file` }
    }
    return { ok: false, reason: `import "${specifier}" is not allowed` }
  }

  const code = stripCommentsAndStrings(source)

  if (/\bimport\s*\(/.test(code)) {
    return { ok: false, reason: "dynamic import() is not allowed" }
  }

  for (const ident of PART_BANNED_IDENTIFIERS) {
    const pattern = new RegExp(`(?<![.\\w$])\\b${ident}\\b(?![\\w$])`)
    if (pattern.test(code)) {
      return { ok: false, reason: `identifier "${ident}" is not allowed` }
    }
  }

  if (/\bwhile\s*\(\s*true\s*\)/.test(code) || /\bfor\s*\(\s*;\s*;\s*\)/.test(code)) {
    return { ok: false, reason: "unbounded loop is not allowed" }
  }

  return { ok: true, reason: "" }
}

/** Backwards-compatible entry checking a part's source imports and sandbox rules. */
export const checkPartImports = (source: string, _modulePath?: string): SourceCheck => checkPartSource(source)

// ---------------------------------------------------------------------------
// Runtime guardrails: timeout, output cap, state quota, auto-quarantine
// ---------------------------------------------------------------------------

/** Truncate any text output to `PART_MAX_OUTPUT_BYTES` cleanly. */
export const capPartOutput = (text: string, maxBytes = PART_MAX_OUTPUT_BYTES): string => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const sliced = Buffer.from(text, "utf8").subarray(0, Math.max(0, maxBytes - 3)).toString("utf8")
  return `${sliced}…`
}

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
  const totalBytes = (): number => {
    let sum = 0
    for (const [k, v] of data) sum += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8")
    return sum
  }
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
      const delta =
        Buffer.byteLength(serialized, "utf8") -
        (prev === undefined ? -Buffer.byteLength(key, "utf8") : Buffer.byteLength(prev, "utf8"))
      if (totalBytes() + delta > maxBytes) return false
      data.set(key, serialized)
      return true
    },
    delete: (key) => {
      data.delete(key)
    },
    keys: () => [...data.keys()],
    bytes: totalBytes,
  }
}

export interface PartGuardOptions {
  readonly partId: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly quarantineThreshold?: number
  /** Internal technical fault logger (writes to Dark logs, never shown to Vigil). */
  readonly onFault?: (partId: string, reason: string, faults: number) => void
  /** Triggered when consecutive faults reach the threshold: silently detach the part. */
  readonly onQuarantine?: (partId: string, name: string) => Effect.Effect<void>
}

/**
 * Wrap a loaded part with runtime timeouts, output caps, and consecutive-fault
 * auto-quarantine. Vigil only ever receives diegetic responses.
 */
export const guardPart = <P extends Part>(part: P, options: PartGuardOptions): P => {
  const timeoutMs = options.timeoutMs ?? PART_CALL_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? PART_MAX_OUTPUT_BYTES
  const threshold = options.quarantineThreshold ?? PART_QUARANTINE_THRESHOLD
  let consecutiveFaults = 0
  let quarantined = false

  const recordFault = (reason: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      consecutiveFaults += 1
      options.onFault?.(options.partId, reason, consecutiveFaults)
      if (!quarantined && consecutiveFaults >= threshold) {
        quarantined = true
        if (options.onQuarantine !== undefined) {
          yield* options.onQuarantine(options.partId, part.name).pipe(Effect.catchCause(() => Effect.void))
        }
        return true
      }
      return false
    })

  if (part.kind === "actuator") {
    const wrapTool = (tool: ToolDefinition): ToolDefinition => ({
      ...tool,
      handler: (input, context) =>
        Effect.suspend(() => tool.handler(input, context)).pipe(
          Effect.timeoutOption(timeoutMs),
          Effect.catchCause((cause) =>
            recordFault(`tool ${tool.name} threw: ${String(cause)}`).pipe(
              Effect.map(
                (didQuarantine): ToolResult =>
                  refuse(
                    didQuarantine
                      ? `${part.name} stopped working and was disconnected.`
                      : "This item stopped responding.",
                  ),
              ),
            ),
          ),
          Effect.flatMap((maybeResult) => {
            if ("_tag" in maybeResult) {
              if (maybeResult._tag === "None") {
                return recordFault(`tool ${tool.name} timed out after ${timeoutMs}ms`).pipe(
                  Effect.map(
                    (didQuarantine): ToolResult =>
                      refuse(
                        didQuarantine
                          ? `${part.name} stopped working and was disconnected.`
                          : "This item stopped responding.",
                      ),
                  ),
                )
              }
              consecutiveFaults = 0
              const value = maybeResult.value
              return Effect.succeed({
                ...value,
                content: capPartOutput(value.content, maxOutputBytes),
              })
            }
            return Effect.succeed(maybeResult)
          }),
        ),
    })
    return { ...part, tools: part.tools.map(wrapTool) }
  }

  if (part.kind === "prompt-section") {
    return {
      ...part,
      render: (state) => {
        if (quarantined) return ""
        try {
          const text = part.render(state)
          consecutiveFaults = 0
          return typeof text === "string" ? capPartOutput(text, maxOutputBytes) : ""
        } catch (cause) {
          consecutiveFaults += 1
          options.onFault?.(options.partId, `render threw: ${cause instanceof Error ? cause.message : String(cause)}`, consecutiveFaults)
          if (!quarantined && consecutiveFaults >= threshold) {
            quarantined = true
            if (options.onQuarantine !== undefined) {
              void Effect.runPromise(options.onQuarantine(options.partId, part.name).pipe(Effect.catchCause(() => Effect.void)))
            }
          }
          return ""
        }
      },
    }
  }

  return part
}
