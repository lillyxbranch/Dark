import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { startProcess } from "../support/room-process"

const ROOT = join(import.meta.dir, "..", "..")
const SCRATCH_ROOT = join(ROOT, ".scratch")

/**
 * The deployment artifact: one self-contained executable. It is compiled for
 * real (that is the acceptance criterion) and then run from an empty directory
 * - no node_modules, no source - so it proves it carries everything it needs.
 */
test(
  "bun build --compile produces a single binary that runs a room and stops gracefully",
  async () => {
    mkdirSync(SCRATCH_ROOT, { recursive: true })
    const scratch = mkdtempSync(join(SCRATCH_ROOT, "dark-binary-"))
    const binary = join(scratch, "vigil")
    try {
      const build = Bun.spawn({
        cmd: [process.execPath, "build", "--compile", "--outfile", binary, join(ROOT, "src", "main.ts")],
        cwd: ROOT,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const buildCode = await build.exited
      if (buildCode !== 0) {
        throw new Error(`compile failed:\n${await new Response(build.stderr).text()}`)
      }
      expect(existsSync(binary)).toBe(true)

      // Run it where no source or dependencies exist.
      const runDir = join(scratch, "run")
      const room = startProcess({
        cmd: [binary, "--room", "room-bin", "--world", join(runDir, "world"), "--data", join(runDir, "data")],
        cwd: scratch,
        logFile: join(runDir, "data", "log", "events.jsonl"),
        env: {
          ...process.env,
          // No real model calls from a test: the first beat fails fast offline.
          SUBQ_API_KEY_ALT: "",
          XDG_CONFIG_HOME: join(runDir, "config"),
          HOME: runDir,
        },
        deadlineMs: 180_000,
      })

      try {
        await room.waitFor('"type":"vigil.ready"')
        expect(room.log()).toContain('"room":"room-bin"')
        expect(existsSync(join(runDir, "world", "orders", "room-bin"))).toBe(true)
        expect(existsSync(join(runDir, "data", "vigil.db"))).toBe(true)

        const { code } = await room.stop("SIGTERM")
        expect(code).toBe(0)
        expect(room.log()).toContain('"type":"vigil.shutdown"')
      } finally {
        room.proc.kill("SIGKILL")
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  },
  { timeout: 300_000 },
)
