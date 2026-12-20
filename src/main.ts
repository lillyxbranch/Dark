import { runDark } from "./dark/boot/dark"
import { parseDarkArgs, usage } from "./dark/cli/options"

/**
 * The Dark world entrypoint: `bun run dark`.
 *
 * Dark boots the world itself — the Amazon fulfillment service and every Vigil
 * room inside `world/rooms/` — as concurrent supervised fibers until interrupted.
 */
if (import.meta.main) {
  const parsed = parseDarkArgs({ args: Bun.argv.slice(2), env: Bun.env })
  if (parsed.kind === "help") {
    console.log(usage)
    process.exit(0)
  }
  if (parsed.kind === "error") {
    console.error(`error: ${parsed.message}\n\n${usage}`)
    process.exit(2)
  }
  runDark(parsed.options)
}
