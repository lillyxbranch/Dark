import { operatorNotes, room } from "./runtime/cli/configure"
import { runRoom } from "./runtime/room/run"

/**
 * The room entrypoint: `bun run vigil` (or the compiled binary).
 *
 * One room is one process: `configure` reads its arguments and makes its
 * volumes, then it opens its mind and starts the harness loop. Nothing here
 * runs when the module is imported as a library.
 */
if (import.meta.main) runRoom(room, operatorNotes)
