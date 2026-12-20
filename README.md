# Dark

**Dark** is the world; **Vigil** ("the one who never sleeps") is the entity that lives in it:
a continuously running autonomous agent harness with senses, actuators, drives and a memory
that behaves like a mind. See `DESIGN.md` for the living design.

## Stack

- Bun 1.4.x + TypeScript
- Effect v4 (`effect@4.1.0`, `@effect/platform-bun@4.1.0`) - pinned; do not upgrade
  Effect casually
- The SubQ HTTP API called directly with `fetch` - no agent framework in between:
  SubQ Savant (`subq-savant-1.4`) for ticks on Chat Completions, SubQ Snap
  (`subq-snap-1.3`) for the subconscious's decisions on the Decisions API. The key
  comes from the `SUBQ_API_KEY_ALT` environment variable (never committed) and the
  API's base URL and model IDs are code constants.

`opencode.jsonc` is not part of the room: it only configures a developer's own OpenCode
sessions (the `bun-docs` MCP server). Vigil never reads it.

## Layout

```
src/
  main.ts                 entrypoint: configure the room, then live until interrupted
  mind/
    tick/                 natural conscious turns, autonomic post-tick filing, working memory
    rhythm/               brainstem: local/world clocks, breathing, heartbeat, restart survival
    limbic/               felt drives and attention focus
    perception/           senses and bounded inbox
    subconscious/         Snap decision judgments, rubrics and deterministic heuristics
    identity/             birth perception card and append-only self-model
    memory/               SQLite mind: store/ (schema, rows, state, facade) + retrieval/ (embedding, ranking, recall)
    sleep/                consolidation, decay, rehearsal, reflection and cron safety net
  body/
    computer/             the room's computer, limits and apps (calculator, chat, notes, Amazon)
    parts/                part loader, import allowlist and the runtime dark/parts SDK
  world/                  the world volume: chat bus and instant/lossless order-status watcher
  providers/subq/         direct SubQ HTTP clients: Savant (ticks/filing/sleep) and Snap (decisions)
  runtime/
    cli/                  argv/env option parsing and room configuration
    room/                 room volume layout and process runner
    harness/              room life wiring, computer assembly and consolidation controller
    logging/              structured JSONL + readable terminal event blocks
  shared/                 pure cross-layer helpers (defensive JSON/type readers, text)
test/                     hermetic tests mirrored under mind/, body/, world/, providers/, runtime/
```

## Running a room

A room is one process with one id and its own data volume:

```sh
bun install
bun run vigil          # room-01, using ./world and ./data/room-01
bun test
bun run typecheck
```

`bun run vigil` starts one room. Its flags (also readable from the environment):

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `--room <id>` | `DARK_ROOM_ID` | `room-01` | the room's id (one path segment) |
| `--world <dir>` | `DARK_WORLD_DIR` | `world` | the shared world directory |
| `--data <dir>` | `DARK_DATA_DIR` | `data/<id>` | the room's own data volume |
| `--capacity <n>` | `DARK_ROOM_CAPACITY` | `100` | how many rooms the world holds |
| `--note <text>` | | | leave a note for Vigil in its inbox (repeatable) |
| `-h`, `--help` | | | usage |

The room creates its shelves in the world (`world/orders/<id>/`,
`world/inventory/<id>/`) and its data directory (the SQLite mind at
`<data>/vigil.db`), then boots. Each room is its own process with its own
volume, so rooms can run side by side - start a second terminal:

```sh
bun run vigil --room room-02 --data data/room-02
```

`SIGINT` (Ctrl+C) and `SIGTERM` interrupt the room gracefully: the current
turn is interrupted, finalizers run (the harness logs `vigil.shutdown`, the
mind is closed) and the process exits 0.

## The single binary

```sh
bun run build        # bun build --compile -> dist/vigil
./dist/vigil --room room-03 --world /srv/dark/world --data /srv/dark/rooms/03
```

The binary is self-contained: it embeds the Bun runtime and the harness, so it
runs where no `node_modules` or source exists.

Every event - Vigil's own (`vigil.room`, `vigil.boot`, `vigil.identity`, ...) - is
written once as a JSONL line and once as a readable tail line, both rendered from
the same event value.
