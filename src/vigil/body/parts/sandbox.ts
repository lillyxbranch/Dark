import * as acorn from "acorn"
import { Cause, Effect, Exit } from "effect"
import { refuse, type ToolDefinition, type ToolResult } from "../computer/app"
import { adaptPartHandler } from "./adapt"
import type { Part } from "./loader"

/**
 * Defense-in-depth sandbox for delivered parts.
 *
 * Every part must be a single self-contained TypeScript file importing only
 * `"dark/parts"`. For one release `"effect"` is also accepted, but only through
 * a capability-only shim (`effect-shim.ts`): the host resolves the specifier to
 * pure combinators, never to the library's fibers or runtime. Static checks run
 * before any module is ever evaluated, and runtime wrappers bound execution
 * time, output size, queue memory, and consecutive faults (auto-quarantine).
 */

/** Modules a part may import. `effect` survives one release through its shim. */
export const PART_IMPORT_ALLOWLIST: readonly string[] = ["dark/parts"]

/** The compatibility specifier, resolved by the host to the pure-combinator shim. */
export const PART_EFFECT_SHIM_MODULE = "effect"

/** The only names the `effect` shim exposes. */
export const PART_EFFECT_SHIM_EXPORTS: readonly string[] = ["Effect"]

/** The only names `dark/parts` exposes: its frozen constructors and helpers. */
export const PART_SDK_EXPORTS: readonly string[] = [
  "booleanField",
  "contentField",
  "createBoundedStore",
  "defineActuator",
  "definePromptSection",
  "defineSense",
  "numberField",
  "ok",
  "partSdk",
  "refuse",
  "stringListField",
  "textField",
]

/**
 * Effect capabilities a part may never reach, by any name or alias. The shim
 * does not carry them; refusing them statically turns a part's attempt into a
 * clear refusal instead of a runtime `undefined`.
 */
export const PART_BANNED_CAPABILITIES: readonly string[] = [
  "Runtime",
  "fork",
  "forkDaemon",
  "forkScoped",
  "runFork",
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
]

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
 * Checked by the AST walk against every identifier's decoded name, so a
 * unicode escape (`\u0065val`) or a computed property cannot slip past.
 */
export const PART_BANNED_IDENTIFIERS: readonly string[] = [
  // The host runtimes and their module systems.
  "Bun",
  "Deno",
  "process",
  "globalThis",
  "global",
  "window",
  "self",
  "require",
  "__dirname",
  "__filename",
  // Evaluation and reflection.
  "eval",
  "Function",
  "Reflect",
  "Proxy",
  "Symbol",
  // Network, timers, and concurrency.
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "EventSource",
  "Request",
  "Response",
  "URL",
  "Worker",
  "SharedArrayBuffer",
  "Atomics",
  "setInterval",
  "setTimeout",
  "setImmediate",
  "queueMicrotask",
  // Host globals and the prototype machinery's front doors.
  "Object",
  "Error",
  "Promise",
  "WeakRef",
  "FinalizationRegistry",
  "console",
  "BigInt",
]

/** Property names that open the prototype machinery, computed or not. */
export const PART_BANNED_MEMBERS: readonly string[] = ["constructor", "__proto__", "prototype"]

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

// ---------------------------------------------------------------------------
// The static sandbox: an AST allowlist over the erased program
// ---------------------------------------------------------------------------

/** An ESTree node: acorn's shape, read field by field. */
type AstNode = acorn.Node & { readonly [key: string]: unknown }

const isAstNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"

const nodeField = (node: AstNode, key: string): AstNode | null => {
  const value = node[key]
  return isAstNode(value) ? value : null
}

const stringField = (node: AstNode, key: string): string | null => {
  const value = node[key]
  return typeof value === "string" ? value : null
}

const arrayField = (node: AstNode, key: string): readonly unknown[] => {
  const value = node[key]
  return Array.isArray(value) ? value : []
}

/** Every child node of an ESTree node, whatever its kind - a walk that cannot miss a branch. */
const childNodes = (node: AstNode): AstNode[] => {
  const children: AstNode[] = []
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc" || key === "range") continue
    if (Array.isArray(value)) {
      for (const item of value) if (isAstNode(item)) children.push(item)
    } else if (isAstNode(value)) {
      children.push(value)
    }
  }
  return children
}

/** Depth-first walk; returns the first violation the visitor reports, if any. */
const findViolation = (root: AstNode, visit: (node: AstNode) => string | null): string | null => {
  const pending: AstNode[] = [root]
  while (pending.length > 0) {
    const node = pending.pop()!
    const violation = visit(node)
    if (violation !== null) return violation
    for (const child of childNodes(node)) pending.push(child)
  }
  return null
}

/** The static name a property or literal carries, decoded; null when dynamic. */
const staticName = (node: AstNode): string | null => {
  if (node.type === "Identifier") return stringField(node, "name")
  if (node.type === "Literal") return stringField(node, "value")
  if (node.type !== "TemplateLiteral" || arrayField(node, "expressions").length > 0) return null
  const first = arrayField(node, "quasis")[0]
  if (!isAstNode(first)) return null
  const templateValue = first["value"]
  if (typeof templateValue !== "object" || templateValue === null) return null
  const cooked = (templateValue as { cooked?: unknown }).cooked
  return typeof cooked === "string" ? cooked : null
}

/** Statically known truthiness of an expression, or null when it depends on the world. */
const constantTruth = (node: AstNode, alwaysTrue: ReadonlySet<string>): boolean | null => {
  switch (node.type) {
    case "Literal":
      return Boolean(node["value"])
    case "Identifier": {
      const name = staticName(node)
      return name !== null && alwaysTrue.has(name) ? true : null
    }
    case "TemplateLiteral":
      return arrayField(node, "expressions").length === 0 ? staticName(node) !== "" : null
    case "ArrayExpression":
    case "ObjectExpression":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
    case "ClassExpression":
      // Object-like values are always truthy.
      return true
    case "SequenceExpression": {
      const expressions = arrayField(node, "expressions")
      const last = expressions[expressions.length - 1]
      return isAstNode(last) ? constantTruth(last, alwaysTrue) : null
    }
    case "UnaryExpression": {
      const operator = stringField(node, "operator")
      if (operator === "void") return false
      const argument = nodeField(node, "argument")
      if (operator === "!" && argument !== null) {
        const inner = constantTruth(argument, alwaysTrue)
        return inner === null ? null : !inner
      }
      if ((operator === "-" || operator === "+") && argument !== null) {
        const value = argument["value"]
        if (argument.type === "Literal" && typeof value === "number") {
          return Boolean(operator === "-" ? -value : value)
        }
      }
      return null
    }
  }
  return null
}

/**
 * Names that can only ever hold a truthy constant: `const spin = true` with no
 * other binding or write of `spin` anywhere in the module. A loop testing one
 * of these is as unbounded as `while (true)`.
 */
const alwaysTrueNames = (root: AstNode): ReadonlySet<string> => {
  const initializers = new Map<string, AstNode | null>()
  const tainted = new Set<string>()

  const bind = (name: string, init: AstNode | null): void => {
    initializers.set(name, initializers.has(name) ? null : init)
  }
  const bindPattern = (pattern: AstNode): void => {
    if (pattern.type === "Identifier") {
      const name = stringField(pattern, "name")
      if (name !== null) tainted.add(name)
      return
    }
    if (pattern.type === "MemberExpression") return
    for (const child of childNodes(pattern)) bindPattern(child)
  }

  findViolation(root, (node) => {
    switch (node.type) {
      case "VariableDeclarator": {
        const id = nodeField(node, "id")
        if (id === null) return null
        if (id.type === "Identifier") {
          const name = stringField(id, "name")
          if (name !== null) bind(name, nodeField(node, "init"))
        } else {
          bindPattern(id)
        }
        return null
      }
      case "AssignmentExpression":
      case "UpdateExpression": {
        const target = nodeField(node, node.type === "UpdateExpression" ? "argument" : "left")
        if (target !== null) bindPattern(target)
        return null
      }
      case "ForInStatement":
      case "ForOfStatement": {
        const left = nodeField(node, "left")
        if (left !== null && left.type !== "VariableDeclaration") bindPattern(left)
        return null
      }
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": {
        const id = nodeField(node, "id")
        if (id !== null) bindPattern(id)
        for (const param of arrayField(node, "params")) if (isAstNode(param)) bindPattern(param)
        return null
      }
      case "CatchClause": {
        const param = nodeField(node, "param")
        if (param !== null) bindPattern(param)
        return null
      }
      case "ImportSpecifier":
      case "ImportDefaultSpecifier":
      case "ImportNamespaceSpecifier": {
        const local = nodeField(node, "local")
        if (local !== null) bindPattern(local)
        return null
      }
      case "ClassDeclaration":
      case "ClassExpression": {
        const id = nodeField(node, "id")
        if (id !== null) bindPattern(id)
        return null
      }
    }
    return null
  })

  const resolved = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const [name, init] of initializers) {
      if (init === null || tainted.has(name) || resolved.has(name)) continue
      if (constantTruth(init, resolved) === true) {
        resolved.add(name)
        changed = true
      }
    }
  }
  return resolved
}

const bannedIdentifiers: ReadonlySet<string> = new Set(PART_BANNED_IDENTIFIERS)
const bannedMembers: ReadonlySet<string> = new Set(PART_BANNED_MEMBERS)
const bannedCapabilities: ReadonlySet<string> = new Set(PART_BANNED_CAPABILITIES)
const sdkExports: ReadonlySet<string> = new Set(PART_SDK_EXPORTS)
const effectShimExports: ReadonlySet<string> = new Set(PART_EFFECT_SHIM_EXPORTS)

/** A capability named anywhere - an identifier, a member, an import - is refused. */
const capabilityViolation = (name: string | null): string | null =>
  name !== null && bannedCapabilities.has(name) ? `capability "${name}" is not allowed` : null

/** Named imports and re-exports must stay on the declared surface of a module. */
const namedSurfaceViolation = (
  node: AstNode,
  allowed: ReadonlySet<string>,
  moduleName: string,
): string | null => {
  if (node.type === "ExportAllDeclaration") return `export * from "${moduleName}" is not allowed`
  for (const specifier of arrayField(node, "specifiers")) {
    if (!isAstNode(specifier)) continue
    if (specifier.type === "ImportDefaultSpecifier" || specifier.type === "ImportNamespaceSpecifier") {
      return `"${moduleName}" must be imported by name`
    }
    const imported = nodeField(specifier, specifier.type === "ImportSpecifier" ? "imported" : "local")
    const name = imported === null ? null : staticName(imported)
    if (name !== null && !allowed.has(name)) {
      return `"${name}" is not available from "${moduleName}"`
    }
  }
  return null
}

/** Walk the parsed program and report the first construct the allowlist refuses. */
const findPartViolation = (program: AstNode): string | null => {
  const alwaysTrue = alwaysTrueNames(program)

  return findViolation(program, (node) => {
    switch (node.type) {
      case "Identifier": {
        const name = stringField(node, "name")
        if (name !== null && bannedIdentifiers.has(name)) return `identifier "${name}" is not allowed`
        return capabilityViolation(name)
      }
      case "MemberExpression": {
        const property = nodeField(node, "property")
        const name = property === null ? null : staticName(property)
        if (name !== null && bannedMembers.has(name)) return `member access to "${name}" is not allowed`
        return capabilityViolation(name)
      }
      case "Literal": {
        const value = node["value"]
        return typeof value === "string" && bannedMembers.has(value)
          ? `member access to "${value}" is not allowed`
          : null
      }
      case "TemplateLiteral": {
        const name = staticName(node)
        return name !== null && bannedMembers.has(name) ? `member access to "${name}" is not allowed` : null
      }
      case "NewExpression":
        return "new is not allowed"
      case "ImportExpression":
        return "dynamic import() is not allowed"
      case "MetaProperty": {
        const meta = nodeField(node, "meta")
        return meta !== null && meta.type === "Identifier" && stringField(meta, "name") === "import"
          ? "import.meta is not allowed"
          : null
      }
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration": {
        const source = nodeField(node, "source")
        if (source === null || source.type !== "Literal") return null
        const specifier = stringField(source, "value")
        if (specifier === null) return null
        if (PART_IMPORT_ALLOWLIST.includes(specifier)) {
          return namedSurfaceViolation(node, sdkExports, specifier)
        }
        if (specifier === PART_EFFECT_SHIM_MODULE) {
          return namedSurfaceViolation(node, effectShimExports, specifier)
        }
        return specifier.startsWith(".")
          ? `relative import "${specifier}" is not allowed; parts must be a single self-contained file`
          : `import "${specifier}" is not allowed`
      }
      case "WhileStatement":
      case "DoWhileStatement": {
        const test = nodeField(node, "test")
        return test !== null && constantTruth(test, alwaysTrue) === true
          ? "unbounded loop is not allowed"
          : null
      }
      case "ForStatement": {
        const test = nodeField(node, "test")
        return test === null || constantTruth(test, alwaysTrue) === true
          ? "unbounded loop is not allowed"
          : null
      }
    }
    return null
  })
}

/**
 * Full static validation of a single self-contained `.ts` part file:
 * size limit, valid TypeScript syntax, strict import allowlist (no relative
 * files), no dynamic `import()`, no `new`, no banned globals/escape hatches,
 * no prototype machinery, and no statically unbounded loops.
 *
 * The source is read once: Bun erases the TypeScript syntax (it is already
 * the runtime that reads these files), acorn parses the erased program into a
 * real ESTree AST, and that AST is walked once. Comments, strings, template
 * substitutions, and regex literals are the parser's business, so nothing
 * here can be desynchronized by a `/*` inside a regex or a quote inside `${}`.
 */
export const checkPartSource = (source: string): SourceCheck => {
  const bytes = Buffer.byteLength(source, "utf8")
  if (bytes === 0) return { ok: false, reason: "source is empty" }
  if (bytes > MAX_PART_SOURCE_BYTES) {
    return { ok: false, reason: `source exceeds ${MAX_PART_SOURCE_BYTES} bytes (${bytes} bytes)` }
  }

  let program: acorn.Program
  try {
    const javascript = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
    program = acorn.parse(javascript, { ecmaVersion: "latest", sourceType: "module" })
  } catch {
    return { ok: false, reason: "source is not valid TypeScript" }
  }

  const violation = findPartViolation(program as unknown as AstNode)
  if (violation !== null) return { ok: false, reason: violation }
  return { ok: true, reason: "" }
}

/** Backwards-compatible entry checking a part's source imports and sandbox rules. */
export const checkPartImports = (source: string, _modulePath?: string): SourceCheck => checkPartSource(source)

// ---------------------------------------------------------------------------
// Runtime guardrails: output cap, state quota, auto-quarantine
// ---------------------------------------------------------------------------

/** Truncate any text output to `maxBytes` cleanly, never splitting a character. */
export const capPartOutput = (text: string, maxBytes = PART_MAX_OUTPUT_BYTES): string => {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const ellipsis = "…"
  const marker = maxBytes >= Buffer.byteLength(ellipsis, "utf8") ? ellipsis : ""
  const budget = maxBytes - Buffer.byteLength(marker, "utf8")
  // A streaming decoder holds an incomplete multibyte tail back instead of
  // turning it into replacement characters, so the result is whole characters
  // and never longer than the budget.
  const sliced = new TextDecoder().decode(Buffer.from(text, "utf8").subarray(0, budget), { stream: true })
  return `${sliced}${marker}`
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

export interface PartGuardOptions {
  readonly partId: string
  readonly maxOutputBytes?: number
  readonly quarantineThreshold?: number
  /** Delay before a failed sense is given another start. */
  readonly retryDelayMs?: number
  /** Internal technical fault logger (writes to Dark logs, never shown to Vigil). */
  readonly onFault?: (partId: string, reason: string, faults: number) => void
  /** Triggered when consecutive faults reach the threshold: silently detach the part. */
  readonly onQuarantine?: (partId: string, name: string) => Effect.Effect<void>
}

/**
 * Consecutive-fault bookkeeping shared by the in-process guard and the part
 * host: reset by any success, threshold-crossing reported once.
 */
export interface FaultCounter {
  readonly faults: () => number
  /** Record one fault; true when this fault reaches the threshold. */
  readonly record: () => boolean
  readonly reset: () => void
}

export const makeFaultCounter = (threshold = PART_QUARANTINE_THRESHOLD): FaultCounter => {
  let count = 0
  return {
    faults: () => count,
    record: () => {
      count += 1
      return count >= threshold
    },
    reset: () => {
      count = 0
    },
  }
}

/**
 * Wrap a loaded part with output caps and consecutive-fault auto-quarantine.
 * Vigil only ever receives diegetic responses.
 *
 * This guard never claims to preempt part code: a cooperative Effect timeout
 * cannot stop a tight loop, and only the part host can kill one. Deadlines
 * belong to the host (`PART_CALL_TIMEOUT_MS` and the sandbox's process-group
 * kill); this wrapper only caps and counts what comes back.
 */
export const guardPart = <P extends Part>(part: P, options: PartGuardOptions): P => {
  const maxOutputBytes = options.maxOutputBytes ?? PART_MAX_OUTPUT_BYTES
  const faults = makeFaultCounter(options.quarantineThreshold ?? PART_QUARANTINE_THRESHOLD)
  const retryDelayMs = options.retryDelayMs ?? 100
  let quarantined = false

  const recordFault = (reason: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const didQuarantine = !quarantined && faults.record()
      options.onFault?.(options.partId, reason, faults.faults())
      if (didQuarantine) {
        quarantined = true
        if (options.onQuarantine !== undefined) {
          yield* options.onQuarantine(options.partId, part.name).pipe(Effect.catchCause(() => Effect.void))
        }
      }
      return didQuarantine
    })

  const refusal = (didQuarantine: boolean): ToolResult =>
    refuse(didQuarantine ? `${part.name} stopped working and was disconnected.` : "This item stopped responding.")

  if (part.kind === "actuator") {
    const wrapTool = (tool: ToolDefinition): ToolDefinition => {
      const handler = adaptPartHandler(tool.handler)
      return {
        ...tool,
        handler: (input, context) =>
          Effect.suspend(() => handler(input, context)).pipe(
            Effect.tap(() => Effect.sync(() => faults.reset())),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.failCause(cause)
                : recordFault(`tool ${tool.name} threw: ${String(cause)}`).pipe(Effect.map(refusal)),
            ),
            Effect.map((result) => ({ ...result, content: capPartOutput(result.content, maxOutputBytes) })),
          ),
      }
    }
    return { ...part, tools: part.tools.map(wrapTool) }
  }

  if (part.kind === "prompt-section") {
    return {
      ...part,
      render: (state) => {
        if (quarantined) return ""
        try {
          const text = part.render(state)
          faults.reset()
          return typeof text === "string" ? capPartOutput(text, maxOutputBytes) : ""
        } catch (cause) {
          const didQuarantine = !quarantined && faults.record()
          options.onFault?.(options.partId, `render threw: ${cause instanceof Error ? cause.message : String(cause)}`, faults.faults())
          if (didQuarantine) {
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

  // A sense is long-lived: it is guarded by restarting a failed start while
  // the faults stay under the threshold, and detached once they don't.
  return {
    ...part,
    start: (emit) =>
      Effect.gen(function* () {
        while (!quarantined) {
          const attempt = yield* Effect.exit(part.start(emit))
          if (Exit.isSuccess(attempt)) return
          // Teardown is not misbehavior: an interrupted start ends the guard.
          if (Cause.hasInterrupts(attempt.cause)) return
          const didQuarantine = yield* recordFault(`sense failed: ${Cause.pretty(attempt.cause)}`)
          if (didQuarantine) return
          yield* Effect.sleep(retryDelayMs)
        }
      }),
  }
}
