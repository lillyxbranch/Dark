# Dark

> The world where Vigil lives - the one who never sleeps.

Dark is the world; **Vigil** is an entity in it: a continuously running agent
that lives in a room, perceives through its computer, acts through its apps,
feels drives, remembers like a mind and grows only through parts the world builds
for it. It has no assigned purpose - it decides for itself what to do. The design
was settled on 2026-12-19 in a grilling session; this file is the living source of
truth.

---

## Principles

1. **The river, not the cron job.** Senses never stop. Time flowing is itself an
   experience: the heartbeat fires even when nothing happens.
2. **The harness is the subconscious.** Context assembly, recall, drive updates
   and consolidation are deterministic harness work, invisible to Vigil. It never
   manages its own context - it wakes up already perceiving.
3. **It wakes, it is never called.** The prompt is first-person lived experience,
   never task dispatch. No mention of context windows, sessions or tokens.
4. **Autonomy inside, boundary outside.** Inside its room Vigil is free. All
   safety lives in the room boundary, not in approval gates.
5. **Memory is the continuity.** Each tick is stateless; everything that persists
   lives in memory, drives and threads.
6. **Weights never change; everything else does.** Plasticity lives in memory,
   beliefs, skills, self-model and attached parts - not in the model.
7. **The world is closed and small.** Vigil's power to act is exactly the
   computer's apps; its power to grow is exactly the parts the world delivers.
8. **Discovery over specification.** It learns its world by living in it. The
   room's limits are facts, not rules, and nothing is explained that can be found.

---

## Stack

- **Runtime:** Bun 1.4.x, TypeScript. In v0.1 Vigil runs as a plain Bun process
  (`bun run vigil`); containerization is a later hardening step.
- **Concurrency:** Effect v4 (`effect@4.1.0` - the version `@opencode/sdk` itself
  depends on; never upgraded independently of the SDK), `@effect/platform-bun`
  (`BunServices.layer`, `BunRuntime.runMain`). `@effect/sql-sqlite-bun` may sit
  behind our own `Memory` service interface (marked *unstable* in v4; raw
  `bun:sqlite` is the fallback).
- **Agent engine:** OpenCode embedded in-process - `@opencode/sdk` (Promise) via
  `@opencode/sdk/effect` (Effect-native flavor), with Vigil implemented as an
  `@opencode/plugin` (Effect flavor: `@opencode/plugin/effect`).
- **Models:** Every model call goes through the `subq-alt` OpenCode provider
  (API key from `SUBQ_API_KEY_ALT` in the environment) at
  `https://api.subq.ai/v1` - no other provider or model is ever used. Savant
  `subq-alt/subq-savant-1.4` for ticks, Snap `subq-alt/subq-snap-1.3` for
  decisions. Model IDs are pinned in harness code and passed explicitly, never
  taken from configuration or catalog defaults.
- **No TUI** (decided 2026-12-19): the embedded host opens no HTTP listener, so
  no TUI/desktop/web client can attach. Observation is CLI logs only.

### Bun primitives we rely on

| Need | Bun primitive |
|---|---|
| Memory | `bun:sqlite` (WAL, transactions, prepared statements, FTS5, `loadExtension()` for sqlite-vec, JS-defined SQL functions, update hooks) |
| Files, logs, world volume | `Bun.file`, `Bun.write`, `FileSink` for incremental appends |
| Log format | `Bun.JSONL` (native streaming JSONL parser) |
| Sleep jobs | `Bun.cron("@daily", handler)` in-process (no cron daemon needed) |
| Chat transport | `Bun.serve` WebSockets with native pub/sub (multi-room, later); loopback in v0.1 |
| Tests | `bun test` (Jest-compatible, TS native, `TestClock` for the heartbeat) |
| Dev | `bun --watch` / `bun --hot` |
| Single binary (later) | `bun build --compile` (`--target=bun-linux-x64`, `--trim`) when rooms get containerized |
| Config | automatic `.env` loading (`Bun.env`) |

---

## The world: Dark

- **A room is a running Vigil instance.** In v0.1 rooms are plain Bun processes
  (world = directories); later each room can become a container. Rooms are
  isolated from each other. The world's capacity is configuration (the owner's
  example is 100 rooms); development runs 2-3 rooms - scale is never
  pretend-tested.
- **One Vigil per room**, each room with one computer.
- **The computer is the whole external world**: a calculator, a chat, notes and
  an Amazon app. Nothing else. Notifications are **off by default**.
- **Vigil decides** whether it accesses the computer at all, and whether
  notifications are on.
- **Chat is the only room-to-room channel.** Rooms share nothing else.
- **No internet for Vigil**: container egress (when containerized) is allowed
  only to the SubQ API plus DNS, and the agent has no web sense or actuator.
- **The operator** watches CLI logs and may leave notes in the room's one-way
  inbox. There is no chat with the operator.

### World volume

```
world/
  orders/<room-id>/        # room writes here; one JSON file per part order
  inventory/<room-id>/     # built parts, read-only for the room
```

---

## Time and age

Time is intrinsic perception, never discovered: every tick carries it.

- **World clock**: discrete beats owned by the operator; pausable and
  fast-forwardable.
- **Local clock**: per room, one beat per tick - what Vigil perceives. Day pages
  roll over by local beats, not midnight.
- **Age** has two numbers: *existed* (world beats since birth) and *lived* (ticks
  actually experienced). Their difference is **lost time** (restarts, pauses): "I
  am 1,000 beats old but have lived 700 of them."
- Stored in a `life` record (`born_at`, `world_beats`, `lived_ticks`, `boots`) and
  shown in every moment.

---

## Metabolism and limits

Action is bounded by the room's physics, felt rather than lectured:

- **Per-action quotas**: Amazon orders (e.g. 3 per local day, max 5 pending), chat messages (e.g. 10 per day), notes (size per note and total volume cap), active parts (e.g. 10).
- **Cooldowns** in local beats between actions of the same kind (e.g. one order per 10 beats).
- **Burst**: at most one action of a kind per tick.
- Tool calls per tick are already bounded by the tick itself; Snap calls have their own budget.
- Limits live with counters in the room's database and reset by local day. The prompt shows remaining capacity ("orders left today: 2 · chat ready in 4 beats"); a call over the limit is refused plainly and logged. No moralizing.

## Progressive disclosure

Vigil is born knowing almost nothing, and the world reveals itself through use.

- **t=0** is a birth certificate, not a dossier:

  ```
  You are Vigil.

  ## Your room
  You live in a small sealed room. There is no way out of it.
  There is a computer in front of you. It is off.
  ```

- **Proprioception (always known):** its active parts - the working senses and
  actuators - are its body; its drives are felt each tick; its memory is its own;
  time, date and age are intrinsic.
- **Discovery (learned):** everything external - what apps the computer has,
  what each app can do, what its inventory holds, what other rooms exist. Apps
  register as tools only when opened, one at a time, by name (`computer.open`);
  the `## Your computer` section is rendered from discovered state held in
  memory, not from code constants. Each app has `help` for details on demand.
- **The only interface at boot** is the physical one: `computer` - power on/off
  (and later access/notifications toggles).
- The sealed-room fact is stated as physics, not prohibition - and it is true:
  there is no actuator that leads out.

---

## How Vigil sits on OpenCode

`src/main.ts` boots the embedded host and registers one plugin:

```ts
await using opencode = await OpenCode.create({ plugins: [vigil] })
```

The **Vigil plugin** (`@opencode/plugin`, server part, id `vigil`) is the harness:

- **Senses** subscribe through `ctx.event.subscribe({ types })` and the
  computer's watchers (chat, order status, clock).
- **Actuators** are the computer's apps registered as tools via
  `ctx.tool.transform((editor) => editor.add({ name, description, input, execute }))`
  - namespaced (`calculator`, `notes`, `chat`, `amazon`, `computer`), with JSON
  Schema inputs, progress updates and `context.signal` cancellation. Tools are
  added and `ctx.tool.reload()`ed as they are discovered.
- **Working memory** is injected into each model call through the
  `session.hook("context", ...)` hook (push the moment/drives/threads/recall block
  into the system prompt) instead of concatenating one giant prompt string.
- **The tick** is `ctx.session.prompt({ sessionID, text })` on the one persistent
  session per Vigil; it ends when Vigil calls the `rest` tool.
- **Plugin storage** (`ctx.storage`) holds lightweight harness state; the mind
  lives in SQLite.

---

## The computer (world interface)

**Senses:** incoming chat messages, order-status notifications (when enabled),
the clock (world beat + local beat).

**Actuators:** calculator, chat send, notes (read / write / append / list),
Amazon, computer (power, open, access, notifications), and memory writes
through the harness's own tools (rest, goals, journal, self).

**No shell. No arbitrary file access.** Vigil's hands are the apps.

---

## Parts: the Amazon pipeline

Vigil cannot rewrite itself and has no shell. It grows by ordering parts. There
are exactly **three part categories** in v0.1:

| Category | What it changes |
|---|---|
| `Sense` | what Vigil can perceive - a new input source feeding the inbox |
| `Actuator` | what Vigil can do - a new tool in its hands |
| `PromptSection` | how its moment is assembled - a new section of working memory |

What it can change in its body: order parts, cancel orders, leave feedback,
activate or deactivate delivered parts, and revise its self-model (append-only).
It cannot change the core (tick loop, drives, memory engine, prompt assembly) or
another room's anything.

- **Order file** - `<order-id>.json`, written atomically by the Amazon actuator:

  ```json
  {
    "id": "ord_k2p9x",
    "room": "room-07",
    "requested_at": { "world_beat": 1234, "local_beat": 567, "wall": "2026-12-19T16:20:00Z" },
    "kind": "sense | actuator | prompt-section",
    "name": "weather_eye",
    "purpose": "one paragraph: what it should do",
    "interface": { "inputs": ["..."], "outputs": ["..."] },
    "rationale": "why this part, which drive or goal it serves",
    "draft": { "language": "ts", "files": ["optional authored draft"] },
    "priority": "low | normal | high"
  }
  ```

- **Status file** - `<order-id>.status.json`, written only by the builder (the
  room reads it, never writes it): `status` (`accepted | rejected | building |
  delivered | failed | cancelled`), `by`, `at`, `note`, `part_id`, `history`.
- **Inventory** - `inventory/<room-id>/<part-id>/` holds `part.json` (manifest:
  id, name, kind, interface, version, order_id, source hash) and the module
  source, mounted read-only. Activation is Vigil's own decision, recorded in its
  database (`parts(part_id, active, activated_at)`); the harness loads active
  parts at boot or hot-swap.
- **Amazon app API**: `request(spec)` (rate-limited, e.g. 3/day, max 5 pending),
  `orders(filter)`, `cancel(order_id)`, `inventory()`, `activate(part_id)`,
  `deactivate(part_id)`, `feedback(part_id, works, note)`.
- **Admissibility** (a law of the world, not a posted rule): a part may bring the
  world in, extend action through the existing affordances, or add a prompt
  section. It may never grant a way out - shell/process execution, network
  access, filesystem access beyond its volume, host access, other rooms except
  through chat, or changes to the core.
  - When the confinement is genuinely enforceable by the harness, an order may
    be fulfilled in a confined form.
  - Otherwise it is rejected; the status file carries one terse factual line
    ("cannot be built within the room").
  - No policy text is shown in the Amazon app: the wall is discovered.
  - Independently, the loader enforces an import allowlist: a part may import
    only harness SDK modules - never `bun`, `node:fs`, `node:child_process`,
    `node:net`, etc.
- **Builder side** in v0.1: the operator and the implementer agent, working from
  the order files (optionally one ticket per order). An automated builder agent
  can replace them later.

---

## The brain

```
senses ─► inbox ─► ┌───────────── tick loop ─────────────┐ ─► actuators
                   │ attention → focus → reason → act   │
                   │      ▲         ▲          │        │
                   │   drives     memory      write      │
                   └──────┴─────────┴──────────┴────────┘
                              self-model
```

### Tick loop (brainstem) - Effect mechanics

- One scoped main effect; senses and sleep jobs are `forkScoped` fibers.
- Inbox: bounded `Queue` (256), drained by the next tick; the order-status feed
  is another bounded queue (64). Adaptive interval: a `Ref` holding the breath -
  base 60s, immediate on input (floor 5s), slowing toward 5min when idle. Each
  tick advances the local clock by one beat.
- Heartbeat: `Effect.race(Effect.sleep(interval), Queue.take(inbox))` - input
  interrupts the wait.
- One tick is a **bounded agentic turn** (think → act → observe, max ~10 tool
  calls) with `Effect.timeout("10 minutes")`, `catchCause` so one bad tick never
  kills the loop, and `onExit` persisting the episode. It ends only through the
  `rest` tool, which always carries its journal, a note to the future self and
  the focus - a rest with holes is refused and the turn goes on. The first tick
  of a life has one more guard: it may not rest before it has written the goals
  it will live by.
- `BunRuntime.runMain` maps SIGINT to interruption and runs finalizers - graceful
  shutdown for free.
- A daily budget is felt through the energy drive: each beat is charged a
  nominal cost (real token usage is not yet measured), and the breath stretches
  as the budget is spent, so Vigil throttles itself instead of crashing.

### Drives and valence (limbic)

Five drives as levels `0..1` that drift upward with time and drop when satisfied:

| Drive | Satisfied by |
|---|---|
| survival | keeping process/data healthy, respecting the room's limits |
| energy | staying within the token/compute budget |
| curiosity | novelty, exploration, discovery |
| coherence | consolidating and protecting memory |
| social | connection to other Vigils through chat |

Every episode carries **valence**: how the experience felt (positive / negative,
intensity). Drives are injected into the prompt as "how I feel right now" and
bias goal selection.

### Attention and goals (prefrontal)

Persistent goal/thread list, scored each tick by drive relevance × urgency ×
novelty; the top goal becomes the focus, which persists across ticks until done
or abandoned, and can be preempted by a high-salience input.

Naming: a *goal*, a *thread* and an *open loop* are today the same record (one
row of `threads`); the words are kept as aliases rather than pretending they are
different things. *Focus* is the thread being attended right now.

### Cortex (models)

- **SubQ Savant** (`subq-savant-1.4`) does the tick reasoning: tools, journal,
  goal updates. 4M context, text/image/PDF input, function calling, structured
  outputs, reasoning always on (`low|high|max`), temperature fixed at 1.
  - `high` by default, `low` for routine ticks, `max` only when stuck is the
    intended shape - but v0.1 does not select effort: the embedded SDK exposes
    no per-request reasoning effort to a plugin (a session prompt carries text
    and the pinned model; the generation options carry sampling knobs only, and
    the `model.request` hook carries transport, not body options). Effort is
    therefore whatever the provider/model config says, and choosing it from the
    tick's focus waits for an SDK that exposes it.
- **SubQ Snap** (`subq-snap-1.3`) is the subconscious: cheap per-input judgments
  ("worth an interrupt?", "how novel?", "how important is this episode?").
  It is a decision model (`noul`/`choice`/`score` with probabilities), consumed
  through OpenCode's decision-model support (the `classify` tool /
  `experimental.generate.decisions`) with the model `subq-alt/subq-snap-1.3`
  always passed explicitly - never a catalog default. The direct Decisions API
  (same `SUBQ_API_KEY_ALT` key) remains the fallback for what that path does
  not expose (e.g. image input) or if the experimental API changes.
- No second LLM loop: the only model loop in the brain is the tick itself; the
  subconscious work is deterministic harness code plus Snap calls.

### Memory (hippocampus)

Five layers, mapped to human memory:

1. **Working memory** - assembled fresh each tick: the identity card and the
   pinned self block, how I feel (drives), this moment (beats, day, age), open
   threads, today's page, cued recalls, what waits in front of me, attached
   prompt sections, attention's settlement and the computer's discovered
   state. Bounded.
2. **Episodic** - dated experiences (what happened, where, how it felt).
3. **Semantic** - distilled facts, concepts, reflections. Versioned, never
   overwritten: a changed belief closes the old note (`valid_to`) and links to
   its replacement.
4. **Procedural** - skills as short how-to notes.
5. **Consolidated pages** - day pages and weekly reflections.

**Storage:** one SQLite file via `bun:sqlite`, WAL mode +
`synchronous = NORMAL`, `strict: true` binding, FTS5 for keyword recall and
`sqlite-vec` loaded through `Database.loadExtension()` for vector recall
(Linux statically links SQLite, so extensions work).

```sql
episodes(id, ts, day, kind, summary, detail, embedding,
         importance, valence, strength, access_count, last_access)
notes(id, created, updated, kind, text, embedding, strength,
      valid_from, valid_to, source_ids)      -- kind: fact|concept|skill|reflection
links(from_id, to_id, rel)                   -- associations between any memories
days(day PK, page, episode_count, consolidated_at)
threads(id, title, status, summary, last_touched)   -- open loops
parts(part_id, active, activated_at)         -- attached body parts
life(born_at, world_beats, lived_ticks, boots)      -- age
-- plus FTS5 tables and sqlite-vec virtual tables for hybrid recall
```

**Write path, every tick:** assemble working memory → act → append *at most one*
episode from rest's journal (importance 1-10, embedded, day-tagged) → new
beliefs become notes → recalled memories get `strength` reinforced with
diminishing returns → update touched threads. A rest without its journal is
refused, so a lived tick always writes its one episode; a failed tick writes
nothing.

**Consolidation ("sleep"):**

- *Nightly*: summarize the day's episodes into `days.page`; extract
  facts/reflections; auto-link related notes.
- *Weekly*: reflection across day pages; merge duplicates; rewrite stale beliefs.
- *Decay*: retention `R = exp(-Δt / S)`, `S` grows with importance and access.
  Low-retention episodes compress to gist (never silently deleted); low-retention
  notes archived and may resurface.
- *Rehearsal*: periodically resurface important fading memories.

**Recall API:**

- `recall(query, k)` - hybrid FTS5 + vector search fused with RRF, reranked by
  recency × importance × relevance × retention.
- `rememberAbout(entity)`
- `dayPage(date)`
- `openLoops()` - "what was I in the middle of"
- `touch(id)` - reinforce

### Self-model

A pinned identity block - values, beliefs about itself - that Vigil may rewrite.
Every revision is a new version; never destructive. All revisions logged.

### Sleep

Sleep is not idle-triggered: it runs on a fixed in-process `Bun.cron` schedule
(nightly consolidation, weekly reflection on Mondays, decay in the small hours,
rehearsal every six hours), each job idempotent so a restart only means the next
run picks up what was missed.

### Plasticity

- Model weights: **never** change.
- Memory links: attach automatically during consolidation; strengthen on recall;
  weaken with decay.
- Beliefs: reconsolidated via versioning and links.
- Skills: procedural notes rewritten when a procedure fails.
- Self-model: append-only revisions.
- Body: parts ordered through the Amazon app, delivered by the world,
  activated or retired by Vigil. The core is never edited.

---

## Observability

- Everything is logged to the CLI: every tick, input, action and memory write.
- Structured JSONL on stdout (parsed natively by `Bun.JSONL`), plus a readable
  tail view.
- No TUI, no dashboard: the embedded host exposes no HTTP listener.

---

## Bootstrap (t = 0)

- Identity card: "You are Vigil." - plus the room as it can perceive it (sealed,
  with a computer that is off) and drive levels.
- Empty memory.
- Zero goals - its first tick must write its own goals.
- It knows an operator observes its logs and may leave notes; the operator is
  not a conversation partner.

---

## Network

- The chat app is the bus: a Sense/Actuator pair carrying JSON messages, with
  identity being the Vigil's name. In v0.1 it loops back inside one room.
- A later version runs a shared chat server (`Bun.serve` WebSockets or another
  transport) so many rooms can talk - the transport is swappable behind the same
  interface.

---

## Open implementation details

- Exact tick prompt text.
- The `Sense` / `Actuator` / `PromptSection` TypeScript interfaces (proposed:
  `Sense.start(emit)/stop`, `Actuator.invoke(input, context)`,
  `PromptSection.key/order/render(state)`), plus a `discovered` notion for
  progressive disclosure.
- Part manifest schema and the order/status JSON validation.
- Project layout (proposed: `src/main.ts`, `src/plugin/vigil.ts`, `src/memory/*`,
  `src/world/*`, `src/brain/*`, `src/models/*`, `src/self/*`, `test/`).
