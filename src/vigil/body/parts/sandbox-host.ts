import { Effect, type Scope } from "effect"
import { existsSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { ToolDefinition, ToolResult } from "../computer/app"
import { refuse } from "../computer/app"
import { startHeapWatchdog, type HeapWatchdog } from "./heap-watchdog"
import type { PartHost, HostLoad } from "./host"
import {
  HOST_FDS,
  HOST_METHODS,
  HOST_NOTICES,
  type HostLoadParams,
  type HostLogNotice,
  type HostPartDescriptor,
  type HostSenseEmitNotice,
  type HostSenseFailedNotice,
  type HostToolCallParams,
} from "./host-protocol"
import {
  capPartOutput,
  makeFaultCounter,
  PART_CALL_TIMEOUT_MS,
  type ActuatorPart,
  type DeliveredPart,
  type FaultCounter,
  type Part,
  type PromptSectionState,
  type SensePart,
} from "./loader"
import { fdChannel, makeRpcPeer, RpcRemoteError, type RpcPeer } from "./rpc"

/**
 * The production part host: a per-room Bun subprocess inside a bubblewrap
 * sandbox. Parts are evaluated there and nowhere else; Dark keeps only
 * proxies (tools, senses, sections) that speak framed JSON-RPC to it.
 *
 * The sandbox has an empty environment, a read-only root with the operator's
 * private surfaces masked, a private tmpfs, no network namespace, its own
 * process group, resource rlimits and the room's inventory mounted read-only.
 * Dark kills the whole group when the host hangs or dies, quarantines the part
 * that was running, restarts the host and restores the others.
 */

export interface PartHostLog {
  readonly event: string
  readonly partId?: string
  readonly message?: string
  readonly detail?: Readonly<Record<string, unknown>>
}

export interface SandboxHostLimits {
  /** Address space a host process may reserve (bytes). */
  readonly addressSpace?: number
  /** CPU seconds the host process tree may burn before the kernel kills it. */
  readonly cpuSeconds?: number
  /** Largest file a part may write (bytes). */
  readonly fileSize?: number
  /** Open file descriptors the host may hold. */
  readonly openFiles?: number
  /** Processes the sandbox may add for the room's user. */
  readonly processes?: number
  /**
   * Resident memory the host process tree may reach (bytes). The watchdog
   * kills the host and quarantines what was running when it is crossed.
   */
  readonly heapBytes?: number
}

export interface SandboxHostOptions {
  /** The room's inventory; mounted read-only inside the sandbox. */
  readonly inventoryDir: string
  /**
   * Paths the sandbox hides behind empty mounts: the world volume and the
   * room's mind. A part sees an empty directory (or an unreadable file) there,
   * never the real thing. The inventory is re-mounted after the masks.
   */
  readonly maskedPaths?: readonly string[]
  /**
   * Paths always hidden, on top of `maskedPaths`: the operator's private
   * surfaces, never a part's business. Defaults to
   * {@link operatorPrivatePaths}. Tests narrow it to prove one mask alone.
   */
  readonly privatePaths?: readonly string[]
  /** Internal technical logging: Dark's event log, never Vigil's eyes. */
  readonly onLog?: (event: PartHostLog) => void
  /** A part was quarantined after a host crash; the body detaches it. */
  readonly onQuarantine?: (partId: string, reason: string) => void
  /** Where bwrap is; defaults to the one on PATH. `null` forces "unavailable". */
  readonly bwrapPath?: string | null
  /** The Bun binary the host runs; defaults to this process's. */
  readonly bunPath?: string
  /** The worker entry; defaults to the sibling `host-worker.ts`. */
  readonly workerPath?: string
  readonly limits?: SandboxHostLimits
  readonly loadTimeoutMs?: number
  readonly callTimeoutMs?: number
  readonly renderTimeoutMs?: number
  /** How often an idle host is pinged for liveness; defaults to `callTimeoutMs`. */
  readonly watchdogIntervalMs?: number
  /** How long a watchdog ping may stay unanswered; defaults to `callTimeoutMs`. */
  readonly watchdogTimeoutMs?: number
}

export const SANDBOX_DEFAULTS = {
  addressSpace: 4 * 1024 * 1024 * 1024,
  cpuSeconds: 3_600,
  fileSize: 16 * 1024 * 1024,
  openFiles: 1_024,
  processes: 16_384,
  // Eight times the measured footprint of a host running the valid-part
  // corpus: generous for honest parts, far below the address-space ceiling.
  heapBytes: 512 * 1024 * 1024,
  loadTimeoutMs: 5_000,
  /** One part call's deadline; the process group is killed when it passes. */
  callTimeoutMs: PART_CALL_TIMEOUT_MS,
  renderTimeoutMs: 1_000,
} as const

/**
 * The operator's private surfaces, hidden from parts by default: every
 * account's home (keys, profiles, dotfiles), temp and runtime state, removable
 * media, service data and logs, and the system's own credential files. A part
 * legitimately needs only the room's inventory, which is mounted back after
 * these masks.
 *
 * `/tmp` is not listed: the sandbox always mounts a fresh tmpfs there.
 */
export const operatorPrivatePaths = (): readonly string[] => [
  homedir(),
  "/home",
  "/root",
  "/var/tmp",
  "/var/lib",
  "/var/log",
  "/var/mail",
  "/run",
  "/mnt",
  "/media",
  "/srv",
  "/opt",
  "/etc/ssh",
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/sudoers",
  "/etc/sudoers.d",
  "/etc/ssl/private",
  "/etc/pki",
]

class HostTimeout extends Error {
  constructor(ms: number) {
    super(`the part host did not answer within ${ms}ms`)
    this.name = "HostTimeout"
  }
}

class HostUnavailable extends Error {
  constructor(reason: string) {
    super(reason)
    this.name = "HostUnavailable"
  }
}

const withTimeout = <A>(promise: Promise<A>, ms: number): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HostTimeout(ms)), ms)
  })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer)) as Promise<A>
}

const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

interface Session {
  readonly generation: number
  readonly proc: Bun.Subprocess
  readonly peer: RpcPeer
  readonly diagnostics: () => string
  /** Watches the process tree's memory; stopped when the session is killed. */
  readonly watchdog: HeapWatchdog
}

interface HostedEntry {
  readonly partId: string
  readonly delivered: DeliveredPart
  readonly part: Part
  /** Where a running sense's emissions go; kept across host restarts. */
  emit: ((text: string) => void) | null
  senseStarted: boolean
  /** Consecutive runtime faults; a success resets it, the threshold detaches. */
  readonly faults: FaultCounter
}

const drain = (stream: ReadableStream<Uint8Array> | undefined, keep: { text: string }): void => {
  if (stream === undefined) return
  const decoder = new TextDecoder()
  void (async () => {
    try {
      for await (const chunk of stream) {
        keep.text = (keep.text + decoder.decode(chunk, { stream: true })).slice(-4_096)
      }
    } catch {
      // the pipe died with the host
    }
  })()
}

class SandboxedHost implements PartHost {
  readonly available: boolean
  readonly unavailableReason?: string
  private readonly options: SandboxHostOptions
  private readonly entries = new Map<string, HostedEntry>()
  /** Parts with a request outstanding on the host, by call count. */
  private readonly inFlight = new Map<string, number>()
  private session: Session | null = null
  private generation = 0
  private lastHandledGeneration = 0
  private lock: Promise<unknown> = Promise.resolve()
  private closed = false
  private watchdog: ReturnType<typeof setInterval> | null = null

  constructor(options: SandboxHostOptions) {
    this.options = options
    const bwrap = options.bwrapPath === null ? null : (options.bwrapPath ?? Bun.which("bwrap"))
    const present = bwrap !== null && existsSync(bwrap)
    this.available = present
    if (!present) {
      this.unavailableReason =
        bwrap === null ? "bubblewrap is not installed" : `bubblewrap is missing at ${bwrap}`
    }
  }

  // -------------------------------------------------------------------------
  // Public port
  // -------------------------------------------------------------------------

  readonly load = (delivered: DeliveredPart): Effect.Effect<HostLoad> =>
    Effect.promise(() => this.loadPart(delivered))

  readonly unload = (partId: string): Effect.Effect<void> => Effect.promise(() => this.unloadPart(partId))

  readonly render = (partId: string, state: PromptSectionState): Effect.Effect<string> =>
    Effect.promise(() => this.renderSection(partId, state))

  readonly running = (): readonly string[] =>
    [...this.entries.values()].filter((entry) => entry.senseStarted).map((entry) => entry.partId)

  readonly close: Effect.Effect<void> = Effect.promise(() =>
    this.exclusive(async () => {
      this.closed = true
      const session = this.session
      this.session = null
      this.entries.clear()
      if (session !== null) await this.killSession(session)
    }),
  )

  // -------------------------------------------------------------------------
  // Operations
  // -------------------------------------------------------------------------

  private async loadPart(delivered: DeliveredPart): Promise<HostLoad> {
    if (!this.available) {
      return { ok: false, reason: this.unavailableReason ?? "the part host is unavailable", unavailable: true }
    }
    const partId = delivered.manifest.id
    let session: Session
    try {
      session = await this.ensureSession()
    } catch (cause) {
      return { ok: false, reason: reasonOf(cause), unavailable: true }
    }
    try {
      const descriptor = await this.request<HostPartDescriptor>(
        session,
        partId,
        HOST_METHODS.load,
        { partId, manifest: delivered.manifest, source: delivered.source } satisfies HostLoadParams,
        this.loadTimeoutMs,
      )
      const part = this.proxyPart(partId, descriptor)
      this.entries.set(partId, {
        partId,
        delivered,
        part,
        emit: null,
        senseStarted: false,
        faults: makeFaultCounter(),
      })
      this.log({ event: "host.part.loaded", partId })
      return { ok: true, part }
    } catch (cause) {
      if (cause instanceof RpcRemoteError) {
        this.log({ event: "host.part.refused", partId, message: cause.message })
        return { ok: false, reason: cause.message }
      }
      this.log({
        event: "host.part.lost",
        partId,
        message: reasonOf(cause),
        detail: { diagnostics: session.diagnostics() },
      })
      await this.crash(session.generation, [partId], reasonOf(cause))
      return { ok: false, reason: `${partId} could not be hosted: ${reasonOf(cause)}` }
    }
  }

  private async unloadPart(partId: string): Promise<void> {
    const entry = this.entries.get(partId)
    if (entry !== undefined) entry.emit = null
    this.entries.delete(partId)
    if (entry?.senseStarted === true) this.log({ event: "host.sense.stopped", partId })
    const session = this.session
    if (session === null || session.proc.exitCode !== null) return
    try {
      await this.request(session, partId, HOST_METHODS.unload, { partId }, this.callTimeoutMs)
    } catch (cause) {
      if (cause instanceof RpcRemoteError) return
      await this.crash(session.generation, [], reasonOf(cause))
    }
  }

  private async renderSection(partId: string, state: PromptSectionState): Promise<string> {
    const entry = this.entries.get(partId)
    if (entry === undefined || entry.part.kind !== "prompt-section") return ""
    let session: Session
    try {
      session = await this.ensureSession()
    } catch {
      return ""
    }
    try {
      const result = await this.request<{ text?: unknown }>(
        session,
        partId,
        HOST_METHODS.sectionRender,
        { partId, state },
        this.renderTimeoutMs,
      )
      entry.faults.reset()
      const text = capPartOutput(typeof result.text === "string" ? result.text : "")
      this.log({ event: "host.section.rendered", partId, detail: { bytes: Buffer.byteLength(text) } })
      return text
    } catch (cause) {
      if (cause instanceof RpcRemoteError) {
        this.log({ event: "host.section.failed", partId, message: cause.message })
        this.recordFault(partId, cause.message)
        return ""
      }
      await this.crash(session.generation, [partId], reasonOf(cause))
      return ""
    }
  }

  private async callTool(
    partId: string,
    toolName: string,
    input: unknown,
    at: HostToolCallParams["at"],
  ): Promise<ToolResult> {
    const entry = this.entries.get(partId)
    let session: Session
    try {
      session = await this.ensureSession()
    } catch {
      return refuse("This item stopped responding.")
    }
    try {
      const result = await this.request<ToolResult>(
        session,
        partId,
        HOST_METHODS.toolCall,
        { partId, toolName, input, at } satisfies HostToolCallParams,
        this.callTimeoutMs,
      )
      entry?.faults.reset()
      if (typeof result !== "object" || result === null || typeof result.content !== "string") {
        return refuse("This item stopped responding.")
      }
      return { ...result, content: capPartOutput(result.content) }
    } catch (cause) {
      if (cause instanceof RpcRemoteError) {
        this.log({ event: "host.tool.failed", partId, message: cause.message })
        const didQuarantine = this.recordFault(partId, cause.message)
        return refuse(
          didQuarantine
            ? `${entry?.part.name ?? "This item"} stopped working and was disconnected.`
            : "This item stopped responding.",
        )
      }
      this.log({ event: "host.tool.lost", partId, message: reasonOf(cause) })
      await this.crash(session.generation, [partId], reasonOf(cause))
      return refuse("This item stopped responding.")
    }
  }

  private startSense(
    partId: string,
    emit: (text: string) => Effect.Effect<void>,
  ): Effect.Effect<void, never, Scope.Scope> {
    const self = this
    return Effect.gen(function* () {
      const entry = self.entries.get(partId)
      if (entry === undefined) return
      entry.emit = (text) => {
        void Effect.runPromise(emit(text)).catch(() => {})
      }
      const started = yield* Effect.promise(() => self.sendSenseStart(partId))
      if (!started) {
        entry.emit = null
        return
      }
      entry.senseStarted = true
      self.log({ event: "host.sense.started", partId })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          entry.senseStarted = false
          entry.emit = null
          const session = self.session
          if (session !== null) {
            void session.peer.request(HOST_METHODS.senseStop, { partId }).catch(() => {})
          }
        }),
      )
      // A sense lives as long as the scope that started it; the host runs the
      // real fiber and pushes its emissions back over RPC.
      yield* Effect.never
    })
  }

  private async sendSenseStart(partId: string): Promise<boolean> {
    let session: Session
    try {
      session = await this.ensureSession()
    } catch {
      return false
    }
    try {
      // The host answers once the start has yielded (or refused): a start that
      // never yields blocks the answer and Dark's deadline kills the host.
      // Whether a sense is really running is reported by `running()`, not here.
      await this.request(session, partId, HOST_METHODS.senseStart, { partId }, this.callTimeoutMs)
      return true
    } catch (cause) {
      if (!(cause instanceof RpcRemoteError)) {
        await this.crash(session.generation, [partId], reasonOf(cause))
      }
      return false
    }
  }

  // -------------------------------------------------------------------------
  // Faults
  // -------------------------------------------------------------------------

  /**
   * One part's runtime fault. Under the threshold a failed sense is simply
   * started again; at it the part is detached for good. Hard kills do not
   * come through here - a missed deadline quarantines its culprit at once,
   * because the host that would have counted it is already gone.
   */
  private recordFault(partId: string, reason: string): boolean {
    const entry = this.entries.get(partId)
    if (entry === undefined) return false
    const reached = entry.faults.record()
    this.log({
      event: "host.part.fault",
      partId,
      message: reason,
      detail: { faults: entry.faults.faults() },
    })
    if (!reached) {
      // A sense whose start failed is simply started again; its proxy start is
      // still waiting (emit is set) while the host owns the running fiber.
      if (entry.part.kind === "sense" && entry.emit !== null) void this.sendSenseStart(partId)
      return false
    }
    this.entries.delete(partId)
    this.log({ event: "host.part.quarantined", partId, message: reason })
    this.options.onQuarantine?.(partId, reason)
    return true
  }

  // -------------------------------------------------------------------------
  // The proxies Dark keeps
  // -------------------------------------------------------------------------

  private proxyPart(partId: string, descriptor: HostPartDescriptor): Part {
    if (descriptor.kind === "actuator") {
      const tools: ToolDefinition[] = (descriptor.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        ...(tool.fields === undefined ? {} : { fields: tool.fields }),
        handler: (input, context) => Effect.promise(() => this.callTool(partId, tool.name, input, context.at)),
      }))
      const part: ActuatorPart = { kind: "actuator", name: descriptor.name, tools }
      return part
    }
    if (descriptor.kind === "prompt-section") {
      return {
        kind: "prompt-section",
        name: descriptor.name,
        key: descriptor.key ?? descriptor.name,
        order: descriptor.order ?? 0,
        // Rendering happens through the host at tick start; this synchronous
        // face exists only because the port's type is shared with local parts.
        render: () => "",
      }
    }
    const part: SensePart = {
      kind: "sense",
      name: descriptor.name,
      start: (emit) => this.startSense(partId, emit),
    }
    return part
  }

  // -------------------------------------------------------------------------
  // Process lifecycle
  // -------------------------------------------------------------------------

  private get loadTimeoutMs(): number {
    return this.options.loadTimeoutMs ?? SANDBOX_DEFAULTS.loadTimeoutMs
  }

  private get callTimeoutMs(): number {
    return this.options.callTimeoutMs ?? SANDBOX_DEFAULTS.callTimeoutMs
  }

  private get renderTimeoutMs(): number {
    return this.options.renderTimeoutMs ?? SANDBOX_DEFAULTS.renderTimeoutMs
  }

  private get watchdogIntervalMs(): number {
    return this.options.watchdogIntervalMs ?? this.callTimeoutMs
  }

  private get watchdogTimeoutMs(): number {
    return this.options.watchdogTimeoutMs ?? this.callTimeoutMs
  }

  private get heapLimitBytes(): number {
    return this.options.limits?.heapBytes ?? SANDBOX_DEFAULTS.heapBytes
  }

  /**
   * A request to the host, remembered as running on `partId` until it settles.
   * If the host dies or is killed meanwhile, those parts are the ones to blame.
   */
  private async request<A>(
    session: Session,
    partId: string,
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<A> {
    this.beginCall(partId)
    try {
      return (await withTimeout(session.peer.request(method, params), timeoutMs)) as A
    } finally {
      this.endCall(partId)
    }
  }

  private beginCall(partId: string): void {
    this.inFlight.set(partId, (this.inFlight.get(partId) ?? 0) + 1)
  }

  private endCall(partId: string): void {
    const count = this.inFlight.get(partId)
    if (count === undefined) return
    if (count > 1) this.inFlight.set(partId, count - 1)
    else this.inFlight.delete(partId)
  }

  private log(event: PartHostLog): void {
    this.options.onLog?.(event)
  }

  private exclusive<A>(operation: () => Promise<A>): Promise<A> {
    const run = this.lock.then(operation, operation)
    this.lock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** The live session, spawned on demand; waits for any restart in progress. */
  private ensureSession(): Promise<Session> {
    return this.exclusive(async () => {
      if (this.closed) throw new HostUnavailable("the part host is closed")
      if (this.session !== null && this.session.proc.exitCode === null) return this.session
      if (!this.available) throw new HostUnavailable(this.unavailableReason ?? "the part host is unavailable")
      return this.spawnSession()
    })
  }

  private command(): string[] {
    const limits = this.options.limits ?? {}
    const command: string[] = []
    const prlimit = Bun.which("prlimit")
    if (prlimit !== null) {
      command.push(
        prlimit,
        `--as=${limits.addressSpace ?? SANDBOX_DEFAULTS.addressSpace}`,
        `--cpu=${limits.cpuSeconds ?? SANDBOX_DEFAULTS.cpuSeconds}`,
        `--fsize=${limits.fileSize ?? SANDBOX_DEFAULTS.fileSize}`,
        `--nofile=${limits.openFiles ?? SANDBOX_DEFAULTS.openFiles}`,
        `--nproc=${limits.processes ?? SANDBOX_DEFAULTS.processes}`,
        "--",
      )
    }
    const bwrap = this.options.bwrapPath ?? Bun.which("bwrap") ?? "bwrap"
    const bun = this.options.bunPath ?? process.execPath
    const worker = this.options.workerPath ?? join(import.meta.dir, "host-worker.ts")
    command.push(
      bwrap,
      "--ro-bind", "/", "/",
      "--tmpfs", "/tmp",
      "--dev", "/dev",
      "--proc", "/proc",
      // Masks last-but-one: after the tmpfs and dev mounts they may target,
      // and before the paths a part legitimately sees are bound back.
      ...this.maskArgs(),
      ...this.allowedArgs(bun, worker),
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      "--chdir", "/",
      "--",
      bun, "run", worker,
    )
    return command
  }

  /** The paths the sandbox must not expose, resolved and classified. */
  private maskedPaths(): { path: string; directory: boolean }[] {
    const wanted = [...(this.options.privatePaths ?? operatorPrivatePaths()), ...(this.options.maskedPaths ?? [])]
    const masked: { path: string; directory: boolean }[] = []
    const seen = new Set<string>()
    // Shortest first: a mask nested in another is applied after its ancestor,
    // so the outer tmpfs cannot shadow it.
    for (const path of [...wanted].sort((a, b) => a.length - b.length)) {
      const absolute = resolve(path)
      if (seen.has(absolute)) continue
      seen.add(absolute)
      const stats = statSync(absolute, { throwIfNoEntry: false })
      if (stats !== undefined) masked.push({ path: absolute, directory: stats.isDirectory() })
    }
    return masked
  }

  /**
   * What a part legitimately sees, bound back after the masks: the Bun
   * executable, the source tree holding the host worker and its SDK/shim
   * (never the whole repository), the modules it resolves, and the room's
   * inventory (which carries the part's own delivered module).
   *
   * The checkout is first covered by an empty mount, so nothing else in it -
   * dotfiles, notes, stray secrets - is reachable. Sources are bound at their
   * real target, and the modules where the worker's imports look for them.
   */
  private allowedArgs(bun: string, worker: string): string[] {
    const repoRoot = resolve(dirname(worker), "..", "..", "..", "..")
    const allowed: string[] = []
    const seen = new Set<string>()
    const add = (source: string, destination = source): void => {
      let real: string
      try {
        real = realpathSync(source)
      } catch {
        return
      }
      const target = resolve(destination)
      if (seen.has(target)) return
      seen.add(target)
      allowed.push("--ro-bind", real, target)
    }
    if (repoRoot !== "/" && existsSync(repoRoot)) allowed.push("--tmpfs", realpathSync(repoRoot))
    add(bun)
    add(join(repoRoot, "src"))
    add(dirname(worker))
    add(join(repoRoot, "node_modules"))
    add(resolve(this.options.inventoryDir))
    return allowed
  }

  /**
   * Hide each masked path behind an empty mount. Directories become a private
   * empty tmpfs; files are bound over with the null device. Applied after the
   * root bind and before the paths a part legitimately sees are bound back.
   */
  private maskArgs(): string[] {
    return this.maskedPaths().flatMap(({ path, directory }) =>
      directory ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path],
    )
  }

  private spawnSession(): Session {
    const generation = ++this.generation
    // Only the host's two RPC descriptors are pipes; stdin, stdout and stderr
    // stay off the wire. The host numbers them (HOST_FDS); Dark holds the
    // other end, so its read side is the host's reply side and vice versa.
    const stdio: ("ignore" | "pipe")[] = ["ignore", "pipe", "pipe"]
    stdio[HOST_FDS.requests] = "pipe"
    stdio[HOST_FDS.replies] = "pipe"
    const proc = Bun.spawn(this.command(), {
      // Bun types stdio as a tuple; this array is exactly its shape.
      stdio: stdio as ["ignore" | "pipe", "ignore" | "pipe", "ignore" | "pipe", ...("ignore" | "pipe")[]],
      detached: true,
      env: {},
    })
    const descriptors = (proc as unknown as { stdio?: (number | null)[] }).stdio ?? []
    const readFd = descriptors[HOST_FDS.replies]
    const writeFd = descriptors[HOST_FDS.requests]
    if (typeof readFd !== "number" || typeof writeFd !== "number") {
      try {
        process.kill(-proc.pid, "SIGKILL")
      } catch {
        proc.kill("SIGKILL")
      }
      throw new HostUnavailable("the part host could not open its rpc descriptors")
    }

    const stdout = { text: "" }
    const stderr = { text: "" }
    drain(proc.stdout, stdout)
    drain(proc.stderr, stderr)

    let session: Session
    const peer = makeRpcPeer(fdChannel(readFd, writeFd), {
      notification: (method, params) => this.handleNotice(method, params),
      onClose: (reason) => {
        if (this.session !== session) return
        void this.crash(generation, null, reason)
      },
    })
    const watchdog = startHeapWatchdog({
      rootPid: proc.pid,
      limitBytes: this.heapLimitBytes,
      onExceeded: (rss, peak) => this.onHeapExceeded(generation, rss, peak),
    })
    session = {
      generation,
      proc,
      peer,
      diagnostics: () => `${stdout.text}${stderr.text}`.trim(),
      watchdog,
    }
    this.session = session
    this.armWatchdog(session)
    this.log({
      event: "host.spawned",
      detail: { pid: proc.pid, generation, masked: this.maskedPaths().map((entry) => entry.path) },
    })

    void proc.exited.then((code) => {
      if (this.session !== session) return
      void this.crash(generation, null, `the part host exited (${code})`)
    })

    return session
  }

  private handleNotice(method: string, params: unknown): void {
    if (method === HOST_NOTICES.senseEmit) {
      const notice = params as HostSenseEmitNotice
      this.entries.get(notice.partId)?.emit?.(notice.text)
      return
    }
    if (method === HOST_NOTICES.senseFailed) {
      const notice = params as HostSenseFailedNotice
      this.recordFault(notice.partId, notice.reason)
      return
    }
    if (method === HOST_NOTICES.log) {
      const notice = params as HostLogNotice
      this.log({
        event: "host.log",
        ...(notice.partId === undefined ? {} : { partId: notice.partId }),
        message: notice.message,
        detail: { level: notice.level },
      })
    }
  }

  // -------------------------------------------------------------------------
  // The liveness watchdog
  // -------------------------------------------------------------------------

  private armWatchdog(session: Session): void {
    this.disarmWatchdog()
    this.watchdog = setInterval(() => {
      void this.checkAlive(session)
    }, this.watchdogIntervalMs)
  }

  private disarmWatchdog(): void {
    if (this.watchdog !== null) clearInterval(this.watchdog)
    this.watchdog = null
  }

  /**
   * An idle host must still answer. A sense that loops after it has yielded
   * blocks the event loop without any request in flight, so no deadline of an
   * ordinary call would ever fire; this ping is that deadline. Only senses can
   * run outside a request, so they are the ones quarantined when it passes.
   */
  private async checkAlive(session: Session): Promise<void> {
    if (this.session !== session || this.inFlight.size > 0) return
    try {
      await withTimeout(session.peer.request(HOST_METHODS.ping, {}), this.watchdogTimeoutMs)
    } catch {
      if (this.session !== session || this.inFlight.size > 0) return
      const senses = [...this.entries.values()]
        .filter((entry) => entry.senseStarted)
        .map((entry) => entry.partId)
      this.log({
        event: "host.unresponsive",
        detail: { generation: session.generation, senses },
      })
      await this.crash(session.generation, senses, "the part host stopped answering")
    }
  }

  private async killSession(session: Session): Promise<void> {
    this.disarmWatchdog()
    session.watchdog.stop()
    session.peer.close("the part host is being restarted")
    try {
      process.kill(-session.proc.pid, "SIGKILL")
    } catch {
      try {
        session.proc.kill("SIGKILL")
      } catch {
        // already gone
      }
    }
    try {
      await session.proc.exited
    } catch {
      // reaped elsewhere
    }
    this.log({ event: "host.killed", detail: { pid: session.proc.pid, generation: session.generation } })
  }

  /**
   * The host's process tree crossed the heap ceiling: it is killed and what
   * was running is quarantined. With nothing in flight every attached part is
   * suspect (a runaway sense owns no request); with nothing attached either,
   * the ceiling is below the host's own footprint and a restart cannot help.
   */
  private onHeapExceeded(generation: number, rss: number, peak: number): void {
    const limit = this.heapLimitBytes
    this.log({ event: "host.memory.exceeded", detail: { generation, rss, peak, limit } })
    const suspects = this.inFlight.size > 0 ? [...this.inFlight.keys()] : [...this.entries.keys()]
    if (suspects.length === 0) {
      this.log({ event: "host.memory.baseline", detail: { generation, rss, limit } })
      return
    }
    void this.crash(generation, suspects, `the part host exceeded its memory limit (${rss} bytes)`)
  }

  /**
   * The host hung or died: kill its process group, quarantine the part that
   * was running, start a fresh host and restore every other attached part.
   */
  private async crash(
    generation: number,
    culprit: string | readonly string[] | null,
    reason: string,
  ): Promise<void> {
    // Captured synchronously: a dying host rejects its calls in this same
    // turn, and those parts must still count as the ones that were running.
    const running = [...this.inFlight.keys()]
    this.inFlight.clear()
    const blamed = culprit === null ? running : typeof culprit === "string" ? [culprit] : culprit

    const quarantined = await this.exclusive(async () => {
      const notices: { partId: string; reason: string }[] = []
      if (generation <= this.lastHandledGeneration) return notices
      this.lastHandledGeneration = generation

      const session = this.session
      this.session = null
      if (session !== null) await this.killSession(session)

      for (const partId of blamed) {
        const entry = this.entries.get(partId)
        if (entry === undefined) continue
        this.entries.delete(partId)
        notices.push({ partId, reason })
      }

      await this.restore(notices)
      return notices
    })

    // The body detaches quarantined parts after the host is healthy again, so
    // its callback may safely talk to the loader (and the host) once more.
    for (const notice of quarantined) {
      this.log({ event: "host.part.quarantined", partId: notice.partId, message: notice.reason })
      this.options.onQuarantine?.(notice.partId, notice.reason)
    }
  }

  /** Put every remaining part back on a fresh host; quarantine what cannot come back. */
  private async restore(quarantined: { partId: string; reason: string }[]): Promise<void> {
    let pending = [...this.entries.values()]
    let guard = pending.length + 2
    while (pending.length > 0 && guard-- > 0) {
      let session: Session
      try {
        session = await this.spawnSession()
      } catch (cause) {
        for (const entry of pending) {
          this.entries.delete(entry.partId)
          quarantined.push({ partId: entry.partId, reason: `the host would not start: ${reasonOf(cause)}` })
        }
        return
      }

      let lost = false
      let current: HostedEntry | null = null
      for (const entry of pending) {
        current = entry
        try {
          await this.request(
            session,
            entry.partId,
            HOST_METHODS.load,
            {
              partId: entry.partId,
              manifest: entry.delivered.manifest,
              source: entry.delivered.source,
            } satisfies HostLoadParams,
            this.loadTimeoutMs,
          )
          if (entry.senseStarted) {
            await this.request(session, entry.partId, HOST_METHODS.senseStart, { partId: entry.partId }, this.callTimeoutMs)
          }
        } catch (cause) {
          if (cause instanceof RpcRemoteError) {
            // The part itself is bad; the host is fine. Quarantine it and go on.
            this.entries.delete(entry.partId)
            quarantined.push({ partId: entry.partId, reason: cause.message })
            continue
          }
          lost = true
          break
        }
      }

      if (!lost) return

      // The host hung while restoring `current`: kill it, quarantine that part
      // and try the rest on a fresh one.
      this.session = null
      await this.killSession(session)
      if (current !== null) {
        this.entries.delete(current.partId)
        quarantined.push({ partId: current.partId, reason: "it could not be restored into the host" })
      }
      pending = [...this.entries.values()]
    }

    // Nothing could be restored safely: fail closed for whatever is left.
    for (const entry of pending) {
      this.entries.delete(entry.partId)
      quarantined.push({ partId: entry.partId, reason: "the host could not be restored" })
    }
    const session = this.session
    this.session = null
    if (session !== null) await this.killSession(session)
  }
}

/** The sandboxed host for one room. Nothing is spawned until a part is loaded. */
export const makeSandboxHost = (options: SandboxHostOptions): Effect.Effect<PartHost> =>
  Effect.sync(() => new SandboxedHost(options))
