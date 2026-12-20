import { Effect } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  makeSandboxHost,
  type PartHostLog,
  type SandboxHostOptions,
} from "../../../vigil/body/parts/sandbox-host"
import { checkPartSource, type DeliveredManifest } from "../../../vigil/body/parts/loader"

/** Hard wall-clock ceiling for verifying a newly generated part before delivery. */
export const VERIFY_TIMEOUT_MS = 5_000

export type VerifyResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

export interface VerifyOptions {
  /** Hard wall-clock ceiling for this verification; defaults to `VERIFY_TIMEOUT_MS`. */
  readonly timeoutMs?: number
  /**
   * Paths the verifying sandbox must not expose: the world volume and the
   * room's mind. `--data` can put the mind outside the world, so callers name
   * both; verification has no business reading either.
   */
  readonly maskedPaths?: readonly string[]
  /** Internal technical logging (Dark's event log), never Vigil's eyes. */
  readonly onLog?: (event: PartHostLog) => void
}

/**
 * The sandbox verification runs under: the same host profile as the room,
 * with the given paths masked. Exported so the containment test can prove the
 * masks at read time - a part really cannot read what was masked - instead of
 * only asserting they were passed to the launcher.
 */
export const verifyHostOptions = (input: {
  readonly inventoryDir: string
  readonly timeoutMs?: number
  readonly maskedPaths?: readonly string[]
  readonly onLog?: (event: PartHostLog) => void
}): SandboxHostOptions => ({
  inventoryDir: input.inventoryDir,
  loadTimeoutMs: input.timeoutMs ?? VERIFY_TIMEOUT_MS,
  callTimeoutMs: input.timeoutMs ?? VERIFY_TIMEOUT_MS,
  ...(input.maskedPaths === undefined ? {} : { maskedPaths: input.maskedPaths }),
  ...(input.onLog === undefined ? {} : { onLog: input.onLog }),
})

/**
 * Verify generated part source before delivery:
 * 1. Static sandbox checks (`checkPartSource`: size, single-file imports, banned globals, loops).
 * 2. The same sandboxed part host the room runs it in: the module is evaluated in
 *    isolation and its exported shape validated, so delivery can never hand the
 *    room a part the host would refuse.
 *
 * The source travels in memory; the verdict is the host's answer on its rpc
 * side channel. Stdout and stderr are diagnostics and are never parsed.
 */
export const verifyGeneratedSource = async (
  manifest: DeliveredManifest,
  source: string,
  options: VerifyOptions = {},
): Promise<VerifyResult> => {
  const staticCheck = checkPartSource(source)
  if (!staticCheck.ok) {
    return { ok: false, error: `Sandbox check failed: ${staticCheck.reason}` }
  }

  const timeoutMs = options.timeoutMs ?? VERIFY_TIMEOUT_MS
  const scratch = mkdtempSync(join(tmpdir(), "dark-amazon-verify-"))
  const host = await Effect.runPromise(
    makeSandboxHost(
      verifyHostOptions({
        inventoryDir: scratch,
        timeoutMs,
        ...(options.maskedPaths === undefined ? {} : { maskedPaths: options.maskedPaths }),
        ...(options.onLog === undefined ? {} : { onLog: options.onLog }),
      }),
    ),
  )
  try {
    const outcome = await Effect.runPromise(
      host.load({ manifest, modulePath: join(scratch, "index.ts"), source }),
    )
    return outcome.ok
      ? { ok: true }
      : { ok: false, error: `Part verification failed: ${outcome.reason}` }
  } finally {
    try {
      await Effect.runPromise(host.close)
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}
