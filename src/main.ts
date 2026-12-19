import { operatorNotes, room } from "./runner/configure"
import { runRoom } from "./runner/run"

/**
 * The room entrypoint: `bun run vigil` (or the compiled binary).
 *
 * `configure` is imported first and the daemon second: module evaluation
 * order is what scopes OpenCode's data root to this room before OpenCode
 * loads (see `runner/configure.ts`). Nothing here runs when the module is
 * imported as a library.
 */
if (import.meta.main) runRoom(room, operatorNotes)
