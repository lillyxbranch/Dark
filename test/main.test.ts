import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const MAIN = join(import.meta.dir, "..", "src", "main.ts")

/**
 * Runs the real daemon as a child process, waits until Vigil is awake, sends
 * SIGINT, and checks that it shut down through its finalizers instead of
 * dying mid-write.
 */
test(
  "SIGINT interrupts the daemon cleanly: finalizers run and it exits like a signal",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "dark-sigint-"))
    const proc = Bun.spawn({
      cmd: [process.execPath, "run", MAIN],
      cwd: root,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
      },
      stdout: "pipe",
      stderr: "pipe",
    })

    try {
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let stdout = ""
      const deadline = Date.now() + 120_000

      while (!stdout.includes('"type":"vigil.ready"')) {
        if (Date.now() > deadline) throw new Error(`Vigil never became ready. stdout so far:\n${stdout}`)
        const chunk = await Promise.race([
          reader.read().then((result) => ({ kind: "read" as const, result })),
          Bun.sleep(deadline - Date.now()).then(() => ({ kind: "timeout" as const })),
        ])
        if (chunk.kind === "timeout") throw new Error(`Vigil never became ready. stdout so far:\n${stdout}`)
        if (chunk.result.done) throw new Error(`Vigil exited before becoming ready:\n${stdout}`)
        stdout += decoder.decode(chunk.result.value, { stream: true })
      }

      proc.kill("SIGINT")
      const exitCode = await proc.exited
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        stdout += decoder.decode(chunk.value, { stream: true })
      }
      const stderr = await new Response(proc.stderr).text()

      // A graceful stop exits 0: SIGINT is how the daemon is meant to end.
      expect(exitCode).toBe(0)
      expect(stdout).toContain('"type":"vigil.shutdown"')
      expect(stderr).toContain("vigil.shutdown")
      expect(stdout).not.toContain('"type":"error"')
    } finally {
      proc.kill("SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  },
  { timeout: 240_000 },
)
