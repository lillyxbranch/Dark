# Dark

**Dark** is the world; **Vigil** ("the one who never sleeps") is the entity that lives in it:
a continuously running autonomous agent harness with senses, actuators, drives and a memory
that behaves like a mind. See `DESIGN.md` for the living design.

## Stack

- Bun 1.4.x + TypeScript
- Effect v4 (`effect@4.1.0`, `@effect/platform-bun@4.1.0`) - the version pinned by the
  installed OpenCode SDK; do not upgrade Effect independently of `@opencode/sdk`
- OpenCode embedded in-process via `@opencode/sdk/effect`, with Vigil implemented as an
  `@opencode/plugin/effect` plugin
- SubQ models (`subq-savant-1.4`, `subq-snap-1.3`) through the globally registered `subq-alt`
  provider; the key comes from the `SUBQ_API_KEY_ALT` environment variable (never committed)

## Layout

```
src/
  main.ts            entrypoint: configure the room, then live until interrupted
  boot.ts            boots the embedded OpenCode host with exactly one Vigil plugin
  runner/            the room process: argv/env, world and data volumes, capacity, signals
  plugin/vigil.ts    the Vigil plugin: one session, the heartbeat, host tools and the context hook
  brain/             the tick harness: senses, attention, drives, working memory, the bounded turn,
                     heartbeat, survival bookkeeping, and the goals/journal/self tools' seam
  computer/          the room's computer: apps (calculator, chat, notes, Amazon), limits, parts
  world/             the world volume: the chat bus and the order-status feed
  memory/            the mind: SQLite journal, notes, threads, day pages and recall
  models/            Vigil's pinned models: Savant for ticks, Snap for judgments
  self/              identity card, the append-only self-model and its tool
  sleep/             the "sleep" work: day pages, extraction, decay, rehearsal and the cron
  logging/           the single event stream: JSONL + readable tail renderings
  shared/            the small helpers every layer shares (text, defensive readers)
  compat/            bundler-only stand-ins for optional native/peer dependencies
test/                hermetic tests: no network, no real model calls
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
`world/inventory/<id>/`), its data directory (the SQLite mind at
`<data>/vigil.db` and OpenCode's data root under it), then boots. Each room gets
its own OpenCode data root, so rooms can run side by side - start a second
terminal:

```sh
bun run vigil --room room-02 --data data/room-02
```

`SIGINT` (Ctrl+C) and `SIGTERM` interrupt the room gracefully: the current
turn is interrupted, finalizers run (the plugin logs `vigil.shutdown`, the
mind is closed) and the process exits 0.

## The single binary

```sh
bun run build        # bun build --compile -> dist/vigil
./dist/vigil --room room-03 --world /srv/dark/world --data /srv/dark/rooms/03
```

The binary is self-contained: it embeds the Bun runtime, the harness and the
OpenCode SDK, so it runs where no `node_modules` or source exists. `src/compat/`
holds bundler-only stand-ins for optional native/peer dependencies the room
never uses (the Claude Agent provider SDK and OpenCode's PTY binding); the
tsconfig `paths` map them only when bundling.

Every event - Vigil's own (`vigil.room`, `vigil.boot`, `vigil.identity`, ...) and every
OpenCode event it perceives - is written once as a JSONL line and once as a readable
tail line, both rendered from the same event value.
