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
- SubQ models (`subq-savant-1.4`, `subq-snap-1.3`) through the `subq-alt` provider declared in
  `opencode.jsonc`; the key comes from the `SUBQ_API_KEY_ALT` environment variable (never committed)

## Layout

```
src/
  main.ts            entrypoint: boot, then live until SIGINT
  boot.ts            boots the embedded OpenCode host with exactly one Vigil plugin
  plugin/vigil.ts    the Vigil plugin: one session, the heartbeat, rest tool and context hook
  brain/             the tick harness: working memory, the bounded turn and the heartbeat
  models/            Vigil's pinned models: Savant for ticks, Snap for judgments
  logging/           the single event stream: JSONL + readable tail renderings
  memory/            the mind: SQLite journal, notes, threads, day pages and recall
  self/              identity card and bootstrap state (empty memory, zero goals)
test/                hermetic tests: no network, no real model calls
```

## Running

```sh
bun install
bun run vigil        # JSONL on stdout, readable tail on stderr; Ctrl+C to stop
bun test
bun run typecheck
```

Every event - Vigil's own (`vigil.boot`, `vigil.identity`, ...) and every OpenCode event it
perceives - is written once as a JSONL line and once as a readable tail line, both rendered
from the same event value.
