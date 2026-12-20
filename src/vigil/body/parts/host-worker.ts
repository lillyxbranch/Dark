import { Cause, Effect, Exit, Fiber, Scope } from "effect"
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { ToolDefinition, ToolResult } from "../computer/app"
import { settlePartResult } from "./adapt"
import {
  HOST_FDS,
  HOST_METHODS,
  HOST_NOTICES,
  type HostLoadParams,
  type HostLogNotice,
  type HostPartDescriptor,
  type HostSectionRenderParams,
  type HostSenseFailedNotice,
  type HostSenseParams,
  type HostToolCallParams,
} from "./host-protocol"
import { capPartOutput, type Part } from "./loader"
import { partSdk } from "./sdk"
import { fdChannel, makeRpcPeer, RPC_ERRORS, type RpcPeer } from "./rpc"
import { validatePartShape } from "./validate"

/**
 * The part host's inside: this module runs in the isolated subprocess, never
 * in Dark. It evaluates delivered modules, validates their shapes, and runs
 * their senses, tools and section renders, speaking framed JSON-RPC over the
 * two descriptors it was given.
 *
 * Everything here is untrusted-adjacent: a part may hang or crash this
 * process at any moment, which is why Dark watches it from outside.
 */

export interface HostWorkerOptions {
  /** Descriptor Dark writes requests to (the host reads). */
  readonly readFd: number
  /** Descriptor the host writes answers and notices to. */
  readonly writeFd: number
  /** Where modules are evaluated; defaults under the system temp dir (a private tmpfs in production). */
  readonly scratchDir?: string
  /** The repository root holding the part SDK and the effect compatibility shim. */
  readonly repoRoot?: string
}

interface RunningSense {
  readonly fiber: Fiber.Fiber<void>
  readonly scope: Scope.Closeable
}

interface HostedEntry {
  readonly partId: string
  readonly part: Part
  readonly tools: Map<string, ToolDefinition>
  readonly sourceFile: string
  sense: RunningSense | null
}

const defaultRepoRoot = join(import.meta.dir, "..", "..", "..", "..")

/**
 * How long a sense start may run before it must have yielded once. A start
 * that proves it yields (suspends or finishes) is answered; one that keeps the
 * event loop hostage never is, and Dark's deadline kills this host.
 */
const SENSE_SETTLE_MS = 100

const describe = (entry: HostedEntry): HostPartDescriptor => {
  const part = entry.part
  if (part.kind === "actuator") {
    return {
      kind: "actuator",
      name: part.name,
      tools: part.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        ...(tool.fields === undefined ? {} : { fields: tool.fields }),
      })),
    }
  }
  if (part.kind === "prompt-section") {
    return { kind: "prompt-section", name: part.name, key: part.key, order: part.order }
  }
  return { kind: "sense", name: part.name }
}

/**
 * The last stop before a reply is framed: whatever a part produced is
 * truncated here, inside the host, so an oversized output never crosses the
 * RPC boundary. Dark caps again on its side; this cap is the one that keeps
 * the frame - and the JSON copy of it - small. Only the fields the protocol
 * knows survive, so a part cannot smuggle extra payload through a reply.
 */
export const boundHostReply = (method: string, reply: unknown): unknown => {
  if (method === HOST_METHODS.toolCall) {
    const result = (reply ?? {}) as Partial<ToolResult>
    return {
      content: typeof result.content === "string" ? capPartOutput(result.content) : "",
      ...(result.isError === true ? { isError: true } : {}),
    }
  }
  if (method === HOST_METHODS.sectionRender) {
    const text = (reply as { text?: unknown } | null)?.text
    return { text: typeof text === "string" ? capPartOutput(text) : "" }
  }
  return reply
}

/** Run the host until its channel closes. */
export const runHostWorker = async (options: HostWorkerOptions): Promise<void> => {
  // Parts see nothing of the world's environment, not even the shell's PWD:
  // the sandbox clears it, and the host clears what the runtime adds back.
  for (const key of Object.keys(process.env)) delete process.env[key]
  const root = mkdtempSync(join(options.scratchDir ?? tmpdir(), "dark-part-host-"))
  const partsDir = join(root, "parts")
  mkdirSync(partsDir, { recursive: true })
  const repoRoot = options.repoRoot ?? defaultRepoRoot
  // Part files live beside a node_modules that offers exactly what a part may
  // import: `effect` (the one-release shim, never the library) and `dark/parts`
  // (the safe SDK). Nothing of the host's own module graph is reachable there.
  const modulesDir = join(root, "node_modules")
  mkdirSync(modulesDir, { recursive: true })
  const effectPackage = join(modulesDir, "effect")
  mkdirSync(effectPackage, { recursive: true })
  writeFileSync(
    join(effectPackage, "package.json"),
    JSON.stringify({ name: "effect", type: "module", exports: { ".": "./index.ts" } }),
  )
  writeFileSync(
    join(effectPackage, "index.ts"),
    `export * from ${JSON.stringify(pathToFileURL(join(repoRoot, "src", "vigil", "body", "parts", "effect-shim.ts")).href)}\n`,
  )
  const darkPackage = join(modulesDir, "dark")
  mkdirSync(darkPackage, { recursive: true })
  writeFileSync(
    join(darkPackage, "package.json"),
    JSON.stringify({ name: "dark", type: "module", exports: { "./parts": "./parts.ts" } }),
  )
  // A live `export *` would republish the SDK's bindings; instead every binding
  // here is the host's deeply frozen snapshot. A module namespace cannot itself
  // be frozen, so the snapshot object is what a part holds as "the SDK".
  const sdkUrl = pathToFileURL(join(repoRoot, "src", "vigil", "body", "parts", "sdk.ts")).href
  writeFileSync(
    join(darkPackage, "parts.ts"),
    [
      `import { partSdk as snapshot } from ${JSON.stringify(sdkUrl)}`,
      `export { snapshot as partSdk }`,
      `export const { ${Object.keys(partSdk).join(", ")} } = snapshot`,
      "",
    ].join("\n"),
  )

  const entries = new Map<string, HostedEntry>()

  let peer: RpcPeer
  const notice = (method: string, params: unknown): void => peer.notify(method, params)
  const log = (level: HostLogNotice["level"], message: string, partId?: string): void =>
    notice(HOST_NOTICES.log, { level, message, ...(partId === undefined ? {} : { partId }) } satisfies HostLogNotice)

  const stopSense = async (entry: HostedEntry): Promise<void> => {
    if (entry.sense === null) return
    const running = entry.sense
    entry.sense = null
    await Effect.runPromise(Fiber.interrupt(running.fiber))
    await Effect.runPromise(Scope.close(running.scope, Exit.void))
    log("info", `sense stopped`, entry.partId)
  }

  const startSense = async (partId: string, entry: HostedEntry): Promise<void> => {
    if (entry.part.kind !== "sense") return
    if (entry.sense !== null) {
      // A live attempt needs nothing; a finished one is cleaned up first.
      if (entry.sense.fiber.pollUnsafe() === undefined) return
      await stopSense(entry)
    }
    const sense = entry.part
    const started = sense.start((text) =>
      Effect.sync(() => notice(HOST_NOTICES.senseEmit, { partId, text: capPartOutput(text) })),
    )
    if (!Effect.isEffect(started)) {
      // No fiber, no lie: the sense is refused instead of reported running.
      log("error", `sense did not start: its start returned no Effect`, partId)
      throw Object.assign(new Error("the sense did not start"), { rpcCode: RPC_ERRORS.refused })
    }
    // The sense owns a scope for as long as it runs: anything it acquires
    // scoped is released when the host stops it, and nothing outlives that.
    const scope = Effect.runSync(Scope.make())
    const fiber = Effect.runFork(
      started.pipe(
        Scope.provide(scope),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            const reason = Cause.pretty(cause)
            log("error", `sense ${partId} stopped: ${reason}`, partId)
            notice(HOST_NOTICES.senseFailed, { partId, reason } satisfies HostSenseFailedNotice)
          }),
        ),
      ),
    )
    entry.sense = { fiber, scope }
    log("info", `sense started`, partId)
    // Answer only once the start has yielded: completed, or suspended. This is
    // what makes a `while (1)` in a sense preemptible - it blocks the answer,
    // and Dark kills the host on the missed deadline. A real sense that runs
    // forever but yields answers after the settle window.
    await Effect.runPromise(Fiber.await(fiber).pipe(Effect.timeoutOption(SENSE_SETTLE_MS)))
  }

  const unload = async (partId: string): Promise<void> => {
    const entry = entries.get(partId)
    if (entry === undefined) return
    await stopSense(entry)
    entries.delete(partId)
    try {
      unlinkSync(entry.sourceFile)
    } catch {
      // the scratch dir is private and discarded with the host
    }
  }

  const load = async (params: HostLoadParams): Promise<HostPartDescriptor> => {
    await unload(params.partId)
    const sourceFile = join(partsDir, `${params.partId.replace(/[^A-Za-z0-9_-]/g, "_")}-${Bun.randomUUIDv7()}.ts`)
    writeFileSync(sourceFile, params.source, "utf8")
    let module: unknown
    try {
      module = await import(pathToFileURL(sourceFile).href)
    } catch (cause) {
      try {
        unlinkSync(sourceFile)
      } catch {
        // private scratch
      }
      throw Object.assign(new Error(cause instanceof Error ? cause.message : String(cause)), {
        rpcCode: RPC_ERRORS.refused,
      })
    }
    // The shape is judged here, where the module really is - Dark only ever
    // sees the descriptor of a part that passed.
    const shape = validatePartShape(params.manifest, module)
    if (!shape.ok) {
      try {
        unlinkSync(sourceFile)
      } catch {
        // private scratch
      }
      throw Object.assign(new Error(`shape: ${shape.message}`), { rpcCode: RPC_ERRORS.refused })
    }
    const entry: HostedEntry = {
      partId: params.partId,
      part: shape.part,
      tools: shape.part.kind === "actuator" ? new Map(shape.part.tools.map((tool) => [tool.name, tool])) : new Map(),
      sourceFile,
      sense: null,
    }
    entries.set(params.partId, entry)
    return describe(entry)
  }

  const handle = async (method: string, raw: unknown): Promise<unknown> => {
    switch (method) {
      case HOST_METHODS.load:
        return load(raw as HostLoadParams)
      case HOST_METHODS.unload:
        await unload((raw as HostSenseParams).partId)
        return {}
      case HOST_METHODS.senseStart: {
        const { partId } = raw as HostSenseParams
        const entry = entries.get(partId)
        if (entry === undefined) throw new Error(`no part ${partId}`)
        await startSense(partId, entry)
        return {}
      }
      case HOST_METHODS.senseStop: {
        const entry = entries.get((raw as HostSenseParams).partId)
        if (entry !== undefined) await stopSense(entry)
        return {}
      }
      case HOST_METHODS.toolCall: {
        const params = raw as HostToolCallParams
        const tool = entries.get(params.partId)?.tools.get(params.toolName)
        if (tool === undefined) throw new Error(`no tool ${params.toolName} on ${params.partId}`)
        // A part handler may return a ToolResult, a promise of one, or an Effect;
        // the host is where all three become one answer.
        return await settlePartResult(tool.handler(params.input, { at: params.at }))
      }
      case HOST_METHODS.sectionRender: {
        const params = raw as HostSectionRenderParams
        const entry = entries.get(params.partId)
        if (entry === undefined || entry.part.kind !== "prompt-section") return { text: "" }
        return { text: entry.part.render(params.state) }
      }
      case HOST_METHODS.ping:
        return { pong: true }
      case HOST_METHODS.shutdown:
        return { goodbye: true }
      default:
        throw Object.assign(new Error(`unknown method ${method}`), { rpcCode: RPC_ERRORS.methodNotFound })
    }
  }

  peer = makeRpcPeer(fdChannel(options.readFd, options.writeFd), {
    // Every reply is bounded here, before the peer serializes it.
    request: async (method, params) => boundHostReply(method, await handle(method, params)),
    onClose: () => log("info", "channel closed"),
  })

  await peer.closed
  for (const entry of entries.values()) await stopSense(entry)
  entries.clear()
  rmSync(root, { recursive: true, force: true })
}

if (import.meta.main) {
  await runHostWorker({ readFd: HOST_FDS.requests, writeFd: HOST_FDS.replies })
}
