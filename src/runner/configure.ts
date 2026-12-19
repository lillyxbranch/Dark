import { parseRoomArgs, usage } from "./options"
import { prepareRoom, type RoomLayout } from "./room"

/**
 * The room this process is, configured as a module side effect.
 *
 * This module is imported *before* the daemon (see `main.ts`), on purpose:
 * OpenCode reads its global roots once, when its modules evaluate, so the
 * room's data root has to be in the environment before any of them load.
 */
export const room: RoomLayout = (() => {
  const parsed = parseRoomArgs({
    // Bun.argv is [runtime, entrypoint, ...args] both for `bun run src/main.ts`
    // and inside a compiled executable (whose entrypoint is a /$bunfs path).
    args: Bun.argv.slice(2),
    env: Bun.env,
  })

  if (parsed.kind === "help") {
    console.log(usage)
    process.exit(0)
  }
  if (parsed.kind === "error") {
    console.error(`vigil: ${parsed.message}\n\n${usage}`)
    process.exit(2)
  }

  const layout = prepareRoom(parsed.options, process.cwd())
  process.env.XDG_DATA_HOME = layout.opencodeData
  return layout
})()
