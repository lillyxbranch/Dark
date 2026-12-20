# Dark

**Dark** is the world; **Vigil** ("the one who never sleeps") is the living entity inside it:
a continuously running autonomous agent harness with senses, actuators, drives and a memory
that behaves like a mind. **Amazon** is the world's fulfillment service that builds and
delivers safe, single-file parts into a room's inventory. See `DESIGN.md` for the living design.

## Stack

- Bun 1.4.x + TypeScript
- Effect v4 (`effect@4.1.0`, `@effect/platform-bun@4.1.0`) - pinned; do not upgrade
  Effect casually
- The SubQ HTTP API called directly with `fetch` - no agent framework in between:
  SubQ Savant (`subq-savant-1.4`) for ticks and Amazon part codegen on Chat Completions,
  SubQ Snap (`subq-snap-1.3`) for subconscious decisions and admissibility on the Decisions API.
  The key comes from `SUBQ_API_KEY_ALT` (never committed) and endpoints/model IDs are code constants.

`opencode.jsonc` is not part of the room: it only configures a developer's own OpenCode
sessions (the `bun-docs` MCP server). Vigil never reads it.

## Layout

```
src/
  main.ts                     entrypoint: `bun run dark` — boots the world (Amazon + rooms)
  dark/                       the world itself
    cli/                      `dark` CLI flags & env parsing
    boot/                     world supervisor, room runner, harness assembly & consolidation
    rooms/                    room directory layout (`world/rooms/<id>/`)
    services/
      amazon/                 automated fulfillment (Snap admissibility, Savant codegen, isolated verification, watcher)
      chat/                   shared live cross-room ChatHub
      orders/                 instant/lossless order-status watcher
    logging/                  structured JSONL + prefixed terminal tail (`[dark]`, `[amazon]`, `[room-01]`)
  vigil/                      the living entity inside a room
    mind/                     tick, rhythm, limbic, perception, subconscious, identity, memory, sleep
    body/
      computer/               the room's computer, limits, and apps (calculator, notes, chat, amazon)
      parts/                  single-file sandbox, runtime limits/quarantine, validator, loader, `dark/parts` SDK
  providers/subq/             direct SubQ HTTP clients: Savant and Snap
  shared/                     pure cross-layer helpers
test/                         hermetic tests mirrored under dark/, vigil/, providers/
```

## Running Dark

```sh
bun install
bun run dark          # boots all rooms in ./world/rooms/ (or creates room-01); add --amazon for the shop
bun test
bun run typecheck
```

`bun run dark` starts the world as a single Bun process running all configured
rooms as concurrent supervised Effect fibers sharing a live `ChatHub`. The Amazon
fulfillment service runs only with `--amazon` (off by default).

### Embedding model

A room embeds with a local ONNX encoder (BGE-small by default) when its files are present,
and falls back to the deterministic n-gram hasher otherwise. The model is large and licensed
separately, so it is never committed:

```sh
bun run embedding:fetch
```

`DARK_EMBEDDING_MODEL_DIR` overrides where the model lives (default
`data/models/bge-small-en-v1.5`, holding `model.onnx` and `vocab.txt`). The ONNX integration
test skips cleanly when the model is absent.

| Flag | Environment | Default | Meaning |
|---|---|---|---|
| `--world <dir>` | `DARK_WORLD_DIR` | `world` | world directory |
| `--rooms <id,id,...>` | | all in `<world>/rooms/` (or `room-01`) | explicit rooms to boot |
| `--room <id>` | `DARK_ROOM_ID` | | boot one specific room |
| `--data <dir>` | `DARK_DATA_DIR` | `<world>/rooms/<id>` | override data dir when booting one room |
| `--capacity <n>` | `DARK_ROOM_CAPACITY` | `100` | how many rooms the world holds |
| `--max-concurrent-requests <n>` | `DARK_MAX_CONCURRENT_REQUESTS` | `32` | SubQ requests in flight across the world |
| `--amazon` | | off | run the Amazon fulfillment service |
| `--no-amazon` | | | kept for compatibility; Amazon is off by default |
| `--only-amazon` | | | run only the Amazon fulfillment service (no rooms) |
| `--once` | | | with `--only-amazon`, process pending orders once and exit |
| `--note <text>` | | | leave a note in the booted room inbox (repeatable) |
| `-h`, `--help` | | | usage |

### World directory layout

```
world/
  logs/
    dark.jsonl                world lifecycle + Amazon fulfillment logs (with internal reasons)
  rooms/
    room-01/
      vigil.db                Vigil's SQLite mind
      logs/events.jsonl       room event log
      orders/                 Amazon orders & diegetic status files
      inventory/              delivered single-file parts
```

`SIGINT` (Ctrl+C) and `SIGTERM` stop Dark gracefully: every room's current turn is
interrupted, finalizers run (`vigil.shutdown`, `dark.shutdown`, SQLite closed) and the process exits 0.
