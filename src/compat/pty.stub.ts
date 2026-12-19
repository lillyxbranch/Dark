/**
 * Build-time stand-in for `@opencode/pty`, OpenCode's persistent terminal
 * binding.
 *
 * Its real implementation resolves a platform-specific native package with
 * `require.resolve` at module load, which cannot work inside a compiled
 * executable. A room has no shell and never opens a terminal - the apps are
 * Vigil's only hands - so the binding is not needed: `binaryPath` is undefined
 * and the PTY service would fall back to a `opencode-pty` on PATH if it were
 * ever asked for one. See tsconfig `paths`.
 */
export const binaryPath: string | undefined = undefined
