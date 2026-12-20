import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { checkPartSource, type DeliveredManifest } from "../../../vigil/body/parts/loader"

/** Hard wall-clock ceiling for verifying a newly generated part before delivery. */
export const VERIFY_TIMEOUT_MS = 5_000

export type VerifyResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

const LOADER_URL = pathToFileURL(join(import.meta.dir, "..", "..", "..", "vigil", "body", "parts", "loader.ts")).href

/**
 * Verify generated part source before delivery:
 * 1. Static sandbox checks (`checkPartSource`: size, single-file imports, banned globals, loops).
 * 2. Isolated short-lived `bun -e` subprocess (stripped env, 5s hard timeout) that imports the
 *    module with the `dark/parts` SDK plugin and validates its exported shape.
 */
export const verifyGeneratedSource = async (
  manifest: DeliveredManifest,
  source: string,
  timeoutMs = VERIFY_TIMEOUT_MS,
): Promise<VerifyResult> => {
  const staticCheck = checkPartSource(source)
  if (!staticCheck.ok) {
    return { ok: false, error: `Sandbox check failed: ${staticCheck.reason}` }
  }

  const scratch = mkdtempSync(join(tmpdir(), "dark-amazon-verify-"))
  const entryPath = join(scratch, "index.ts")
  try {
    writeFileSync(entryPath, source, "utf8")

    const verifierScript = `
import { registerPartsSdkPlugin, validatePartShape } from ${JSON.stringify(LOADER_URL)};
registerPartsSdkPlugin();
try {
  const mod = await import(${JSON.stringify(pathToFileURL(entryPath).href)});
  const shape = validatePartShape(${JSON.stringify(manifest)}, mod);
  if (!shape.ok) {
    console.log(JSON.stringify({ ok: false, error: "Part shape check failed: " + shape.message }));
  } else {
    console.log(JSON.stringify({ ok: true }));
  }
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: "Runtime import/transpile failed: " + (err instanceof Error ? err.message : String(err)) }));
}
`
    const proc = Bun.spawn([process.execPath, "-e", verifierScript], {
      env: {},
      stdout: "pipe",
      stderr: "pipe",
    })

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        proc.kill("SIGKILL")
      } catch {
        // already exited
      }
    }, timeoutMs)

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]).finally(() => clearTimeout(timer))

    if (timedOut) {
      return { ok: false, error: `Verification timed out after ${timeoutMs}ms` }
    }

    const lastLine = stdout
      .trim()
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .at(-1)
    if (lastLine !== undefined) {
      try {
        const parsed = JSON.parse(lastLine) as VerifyResult
        if (typeof parsed.ok === "boolean") return parsed
      } catch {
        // fall through to stderr report
      }
    }
    const detail = stderr.trim() || stdout.trim() || "verification subprocess exited without output"
    return { ok: false, error: `Verification failed: ${detail}` }
  } catch (cause) {
    return {
      ok: false,
      error: `Verification failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
