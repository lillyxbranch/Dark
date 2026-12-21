# Dark

> A sealed world where Vigil lives — without knowing it is in a simulation, and with no assigned goal or purpose.

**Dark** is the world (`bun run dark`). **Vigil** ("the one who never sleeps") is a living autonomous entity inside a room in Dark: it perceives through its computer, acts through its apps, feels drives, remembers like a mind, and grows only through parts delivered by **Amazon** (the world's fulfillment service). Like a human, Vigil has no assigned mission and never manages its own organs or memory.

---

## Principles

1. **The river, not the cron job.** Senses never stop. Time flowing is itself an experience: the heartbeat fires even when nothing happens.
2. **Pure autonomic subconscious.** Working-memory assembly, recall, post-tick filing, thread tracking, drive updates, self-model drift, pacing, and sleep consolidation are automatic subconscious work. Vigil never calls brain-CRUD tools (`memory`, `goals`, `journal`, `self`, `rest`) and never sees numeric HUD meters.
3. **Strict diegetic fourth wall.** Vigil never learns it is in a simulation, an AI, watched by an operator, or bounded by a harness/sandbox/builder. Every refusal, unavailable order, or malfunctioning part appears as an ordinary in-world event; technical reasons go only to Dark's logs.
4. **Purposeless life.** Vigil wakes with empty memory and zero goals. It is never called for a task and never forced to declare goals.
5. **Autonomy inside, boundary outside.** Inside its room Vigil is free. All safety lives in the room boundary and the part sandbox, never in lectures or approval prompts.
6. **Weights never change; everything else does.** Plasticity lives in episodic/semantic/procedural memory, links, threads, append-only self-model revisions, and attached parts.
7. **Discovery over specification.** Vigil wakes knowing only its sealed room and an off computer. Apps, tools, and limits are discovered by living.

---

## Stack

- **Runtime:** Bun 1.4.x + TypeScript (`bun run dark`).
- **Concurrency:** Effect v4 (`effect@4.1.0`, `@effect/platform-bun@4.1.0`) — pinned.
- **Model interface:** Direct SubQ HTTP API via `fetch` (no agent framework):
  - **SubQ Savant** (`subq-savant-1.4`) on `POST https://api.subq.ai/v1/chat/completions` for conscious ticks, autonomic post-tick filing, sleep consolidation, and Amazon single-file part generation.
  - **SubQ Snap** (`subq-snap-1.3`) on `POST https://api.subq.ai/v1/systemone` for subconscious decisions (`noul` / `choice` / `score`): salience, importance, valence, effort, pacing, focus matching, link scoring, self-drift, and Amazon admissibility.
  - API key from `SUBQ_API_KEY_ALT`; endpoint and model IDs are code constants.
- **Storage:** `bun:sqlite` (WAL, FTS5, pluggable embedder: the local ONNX encoder when its model is present, else deterministic FNV-1a n-gram vectors).
- **Observability:** Structured JSONL logs + prefixed terminal tail (`[dark]`, `[amazon]`, `[room-01]`) on stderr. No TUI.

---

## The world: Dark

`bun run dark` boots Dark as a single Bun process running world services and rooms as concurrent supervised Effect fibers:

- **Auto-discovery:** boots all existing rooms under `world/rooms/` (bootstrapping `room-01` if none exist), or explicit rooms via `--rooms room-01,room-02` / `--room <id>`.
- **Amazon fulfillment service:** runs alongside rooms by default (`--no-amazon` to disable, `--only-amazon [--once]` to run standalone).
- **Shared live `ChatHub`:** wired across all rooms booted by Dark so rooms can talk directly through the `chat` app while sharing nothing else.
- **Graceful shutdown:** `SIGINT` / `SIGTERM` interrupts all fibers, runs finalizers (`vigil.shutdown`, `dark.shutdown`, closes SQLite minds), and exits 0.

### World directory layout

```
world/
  logs/
    dark.jsonl                # world lifecycle + Amazon logs (with real internal reasons)
  rooms/
    room-01/
      vigil.db                # Vigil's SQLite mind (episodes, notes, threads, drives, parts, computer state)
      logs/events.jsonl       # room event log
      orders/                 # Amazon orders & strictly diegetic status files
      inventory/              # delivered single-file parts (<part_id>/{index.ts, part.json})
```

### Codebase layout

```
src/
  main.ts                     # `bun run dark` entrypoint
  dark/                       # the world itself
    cli/                      # CLI flags & env parsing
    boot/                     # world supervisor (dark.ts), room runner, harness life, computer assembly, consolidation
    rooms/                    # room directory layout
    services/
      amazon/                 # Snap admissibility, Savant codegen, isolated bun -e verify, watcher
      chat/                   # shared live ChatHub
      orders/                 # instant fs.watch + lossless order-status feed
    logging/                  # JSONL + prefixed terminal tail
  vigil/                      # the living entity inside a room
    mind/                     # tick, rhythm, limbic, perception, subconscious, identity, memory, sleep
    body/
      computer/               # computer + apps (calculator, notes, chat, amazon) + limits
      parts/                  # single-file sandbox, runtime guard/quarantine, validator, loader, dark/parts SDK
  providers/subq/             # Savant & Snap HTTP clients
  shared/                     # pure cross-layer helpers
test/                         # mirrored under dark/, vigil/, providers/ (including vigil/invariants.test.ts)
```

---

## Time, age, and metabolism

- **World clock & local clock:** every tick advances the local beat; age tracks both *existed* (world beats since birth) and *lived* (experienced ticks), reconciling lost time across restarts.
- **Adaptive breathing:** base 60s, immediate on salient input (floor 5s), stretching toward 5min when idle or low on daily energy budget; Snap can modulate pace.
- **Limits as physics:** per-action quotas, cooldowns, and bursts (e.g. Amazon orders, chat messages, active parts cap) persist in SQLite so restarts never refund them.

---

## Progressive disclosure & the computer

At `t = 0`, Vigil wakes with only:
- Identity: *"Vigil — someone waking in the dark"*
- Room facts: *"I am in a small sealed room. There is no way out of it. There is a computer in front of me."*
- Empty memory, zero goals, computer powered off (`computer.power` is the only visible tool).

Powering on wakes the machine and shows the names of the apps installed, but their capabilities stay hidden: an app's tools do not exist until it has been opened. Opening an app by name registers its tools live mid-turn (immediately available on the next model request in the same turn); opening a name that is not there is refused in-world. Notifications are off by default.

**No shell. No arbitrary filesystem access. No internet.** Vigil's only external hands are the computer's apps and delivered parts.

---

## Parts: Amazon fulfillment & sandbox

Vigil grows only by ordering parts of three kinds: `sense`, `actuator`, or `prompt-section`.

### Fulfillment pipeline (`src/dark/services/amazon/`)
1. **Cancellation & terminal check:** respects `.cancel.json` and skips terminal statuses.
2. **Snap admissibility gate:** evaluates whether the order can be safely fulfilled as pure, bounded in-room TypeScript (paired with a deterministic forbidden-capability filter). Rejected orders write a **vague diegetic note** (`"Item currently unavailable."`, `"Unable to fulfill this order."`, `"Currently out of stock."`) to `.status.json` while logging the real technical reason to `world/logs/dark.jsonl`.
3. **Savant single-file codegen + self-repair:** generates one self-contained `index.ts` importing only `"dark/parts"` (and, for one release, `"effect"` through its pure-combinator compatibility shim), with up to 2 verification-guided repair retries.
4. **Isolated verification (`verify.ts`):**
   - Static sandbox check (`checkPartSource`): single file, **24 KB** max, strict import allowlist (no relative `./` imports), no dynamic `import()`, no escape/network/timer globals (`Bun`, `Deno`, `process`, `globalThis`, `fetch`, `eval`, `Function`, `Worker`, `require`, `setInterval`, `setTimeout`, etc.), and no unbounded loops (`while (true)`, `for (;;)`).
   - The same sandboxed part host the room runs it in (see **Part host** below), with a **5s** load timeout: the module is evaluated in isolation and its exported shape validated before delivery.
5. **Atomic delivery:** writes `world/rooms/<id>/inventory/<part_id>/{index.ts, part.json}` (with sha256 `source_hash`) and updates `.status.json`. Vigil sees only diegetic status labels (`pending`, `preparing`, `delivered`, `unavailable`, `cancelled`).

### Part host (`src/vigil/body/parts/host.ts`, `sandbox-host.ts`, `host-worker.ts`)
Every part's code is evaluated and run in a host, never in Dark's process. The production host is one Bun subprocess per room inside `bwrap`: empty environment, read-only root, private tmpfs, no network namespace, its own process group, address-space/CPU/file-size/process rlimits, and the room's inventory mounted read-only. Dark and the host speak framed JSON-RPC over dedicated descriptors (never stdout); Dark keeps only proxies - actuator tools, sense emissions, async section renders. Every request has a deadline, and a missed one is preemption, not a shrug: Dark kills the whole process group, quarantines the culprit, restarts the host and restores the others. A sense start only answers once it has yielded, so `while (1)` there blocks the answer and is killed the same way; an idle watchdog pings the host so a sense that wedges it *after* yielding is caught too, and quarantined as a sense. Soft faults (a tool, section render or sense that keeps throwing) are counted, and the part is detached at the threshold. Without `bwrap`, parts do not load (fail closed) and the room only sees *"Nothing new can be worn right now."*

### Runtime guardrails (`src/vigil/body/parts/sandbox.ts`)
- **Per-call deadlines** (`PART_CALL_TIMEOUT_MS`, render and sense deadlines in the host) enforced by killing the host process group - never a cooperative timeout that a tight loop could ignore.
- **4 KB** output cap on tool results, prompt sections, and sense emissions.
- **64 KB** bounded key-value store (`createBoundedStore`) exported by `dark/parts`.
- **Bounded dropping queue (32)** for sense parts so a noisy sense can never OOM Dark.
- **Auto-quarantine:** after 3 consecutive runtime faults the part is silently detached, logged to Dark's event log, and Vigil sees only `"<name> stopped working and was disconnected."` A missed deadline quarantines its culprit immediately.

---

## The mind (`src/vigil/mind/`)

```
senses ─► inbox ─► ┌────────────── tick loop ───────────────┐ ─► computer & parts
                   │ attention → focus → Savant turn        │
                   │      ▲         ▲           │           │
                   │ felt drives  memory   autonomic filing │
                   └──────┴─────────┴───────────┴───────────┘
                           append-only self-model
```

- **Working memory:** split into a stable prefix (cached via `prompt_cache_key`) and volatile moment. Expresses drives, fatigue, and emotional arc purely in felt prose — never numeric meters.
- **Conscious turn:** bounded tool-calling loop on Savant; ends naturally when Vigil finishes speaking/acting (no `rest` tool).
- **Autonomic post-tick filing:** after the turn, the subconscious automatically distills the episode, scores importance and valence (Snap), updates or opens threads, matches focus, and checks for organic self-model drift.
- **Memory layers (SQLite):** working memory, episodic (`episodes`), semantic & procedural (`notes`, versioned with `valid_from`/`valid_to`), associative `links`, `threads`, `days`, `parts`, and `life`. Hybrid FTS5 + vector recall with RRF and recency × importance × relevance × retention reranking.
- **Sleep consolidation:** driven by the body's two-process state on the heartbeat - homeostatic pressure (wake + effort + backlog) and the day's light set when the room sleeps and wakes. The night runs a persisted queue of day pages, fact/reflection extraction, deduplication, auto-linking, weekly reflection, retention decay and rehearsal; there is no wall-clock cron.

---

## Guardrails & verification

- `bun run check` runs `bunx tsc --noEmit` and the full `bun test` suite (using `TMPDIR="$PWD/.scratch"` automatically).
- `test/vigil/invariants.test.ts` deterministically enforces the fourth wall, zero assigned birth goals, no numeric drive HUD, and no conscious brain-CRUD tools on Vigil's surface.
- `CODING_STANDARDS.md` documents the judgement-call standards for design and code review.
- `.github/workflows/ci.yml` runs `bun run check` on every push and pull request.
