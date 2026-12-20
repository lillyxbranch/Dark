import { readFileSync } from "node:fs"

/**
 * A real room process in a test: spawned, read incrementally, stoppable.
 *
 * Tests drive the entrypoint the way an operator does - through argv, signals
 * and the files it leaves behind - never by calling into the daemon's modules.
 */
export interface RoomProcess {
  readonly proc: Bun.Subprocess<"ignore", "pipe", "pipe">
  /** Everything the process has written to stdout so far. */
  readonly stdout: () => string
  /** Everything the process has written to stderr so far. */
  readonly stderr: () => string
  /** Everything in the room's JSONL log file so far (empty without a log file). */
  readonly log: () => string
  /** Wait until one of stdout, stderr or the log file contains `needle`. */
  readonly waitFor: (needle: string) => Promise<void>
  /** Wait for it to end on its own and resolve with its exit code and full output. */
  readonly finish: () => Promise<{ code: number | null; stdout: string; stderr: string }>
  /** Signal it and resolve with its exit code and full output. */
  readonly stop: (signal: NodeJS.Signals) => Promise<{ code: number | null; stdout: string; stderr: string }>
}

export interface RoomProcessOptions {
  readonly cmd: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string | undefined>
  /** The room's JSONL log file, read alongside stdout/stderr when waiting. */
  readonly logFile?: string
  /** How long to wait for output before giving up, in milliseconds. */
  readonly deadlineMs?: number
}

export const startProcess = (options: RoomProcessOptions): RoomProcess => {
  const proc = Bun.spawn({
    cmd: [...options.cmd],
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
  })

  let stdout = ""
  let stderr = ""
  const decoder = new TextDecoder()
  const pumps: Promise<void>[] = []
  const pump = (stream: ReadableStream<Uint8Array>, append: (text: string) => void): Promise<void> => {
    const reader = stream.getReader()
    return (async () => {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) return
        append(decoder.decode(chunk.value, { stream: true }))
      }
    })()
  }
  pumps.push(pump(proc.stdout, (text) => (stdout += text)))
  pumps.push(pump(proc.stderr, (text) => (stderr += text)))

  const readLog = (): string => {
    if (!options.logFile) return ""
    try {
      return readFileSync(options.logFile, "utf8")
    } catch {
      return ""
    }
  }

  const settle = async () => {
    const code = await proc.exited
    await Promise.all(pumps)
    return { code, stdout, stderr }
  }

  return {
    proc,
    stdout: () => stdout,
    stderr: () => stderr,
    log: readLog,
    waitFor: async (needle) => {
      const deadline = Date.now() + (options.deadlineMs ?? 120_000)
      for (;;) {
        if (`${stdout}${stderr}${readLog()}`.includes(needle)) return
        if (Date.now() > deadline) {
          throw new Error(`never saw ${needle}. stdout:\n${stdout}\nstderr:\n${stderr}\nlog:\n${readLog()}`)
        }
        if (proc.exitCode !== null) {
          throw new Error(`exited before ${needle}. stdout:\n${stdout}\nstderr:\n${stderr}\nlog:\n${readLog()}`)
        }
        await Bun.sleep(100)
      }
    },
    finish: settle,
    stop: async (signal) => {
      proc.kill(signal)
      return settle()
    },
  }
}
