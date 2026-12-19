# Dark

> The world where Vigil lives - the one who never sleeps.

Dark is the world; **Vigil** is an entity in it: a continuously running agent
with senses, actuators, drives and a memory that behaves like a mind. It has no
assigned purpose - it decides for itself what to do. Each Vigil runs in its own
lightweight container; many Vigils will later form a network. The design was
settled on 2026-12-19 in a grilling session; this file is the living source of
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
4. **Autonomy inside, boundary outside.** Inside its container Vigil is
   unrestricted. All safety lives in the container boundary, not in approval gates.
5. **Memory is the continuity.** Each tick is stateless; everything that persists
   lives in memory, drives and threads.
6. **Weights never change; everything else does.** Plasticity lives in memory,
   beliefs, skills, self-model and self-authored tools - not in the model.

---

## Stack

- **Runtime:** Bun 1.4.x, TypeScript.
- **Concurrency:** Effect v4 (`effect@4.0.1` - the version pinned by OpenCode's
  Effect SDK), `@effect/platform-bun` (`BunServices.layer`, `BunRuntime.runMain`),
  `@effect/sql-sqlite-bun` behind our own `Memory` service interface (it is
  marked *unstable* in v4; raw `bun:sqlite` is the fallback).
- **Agent engine:** OpenCode embedded in-process - `@opencode/sdk` (Promise) via
  `@opencode/sdk/effect` (Effect-native flavor), with Vigil implemented as an
  `@opencode/plugin` (Effect flavor: `@opencode/plugin/effect`).
- **Models:** SubQ Savant 1.4 and SubQ Snap 1.3 via `https://api.subq.ai/v1`.
- **No TUI** (decided 2026-12-19): the embedded host opens no HTTP listener, so
  no TUI/desktop/web client can attach. Observation is CLI logs only.

### Bun primitives we rely on

| Need | Bun primitive |
|---|---|
| Memory | `bun:sqlite` (WAL, transactions, prepared statements, FTS5, `loadExtension()` for sqlite-vec, JS-defined SQL functions, update hooks) |
| Shell actuator | `Bun.$` (in-process bash-like shell; interpolation escaped by default) |
| Raw processes | `Bun.spawn` |
| Files, inbox, logs | `Bun.file`, `Bun.write`, `FileSink` for incremental appends |
| Log format | `Bun.JSONL` (native streaming JSONL parser) |
| Sleep jobs | `Bun.cron("@daily", handler)` in-process (no cron daemon needed in the container) |
| Bus (later) | `Bun.serve` WebSockets with native pub/sub (or TCP/Redis clients) |
| Tests | `bun test` (Jest-compatible, TS native, `TestClock` for the heartbeat) |
| Dev | `bun --watch` / `bun --hot` |
| Container image | `bun build --compile` single-file executable (`--target=bun-linux-x64`, `--trim`) |
| Config | automatic `.env` loading (`Bun.env`) |

---

## Runtime and container boundary

- Docker (system daemon for development; rootless daemon + gVisor `runsc` runtime as the hardening step), one container per Vigil.
- Only its own data volume is mounted; no host paths.
- CPU / memory / disk caps.
- Internet egress allowed; no host services reachable.
- It grows by attaching parts, not by rewriting itself: the core stays
  read-only in the image, while replaceable parts (`Sense`, `Actuator`,
  `PromptSection`) live on its data volume. A pristine image is kept outside so
  a fresh Vigil can always be booted.
- The operator holds the kill switch.
- Later: multiple Vigils on a shared bus (see *Network*).

---

## How Vigil sits on OpenCode

`src/main.ts` boots the embedded host and registers one plugin:

```ts
await using opencode = await OpenCode.create({ plugins: [vigil] })
```

The **Vigil plugin** (`@opencode/plugin`, server part, id `vigil`) is the harness:

- **Senses** subscribe through `ctx.event.subscribe({ types })`, filesystem watchers,
  the one-way inbox file and the bus.
- **Actuators** are registered as tools via
  `ctx.tool.transform((editor) => editor.add({ name, description, input, execute }))`
  - namespaced (`vigil_shell`, `vigil_http`, ...), with JSON Schema inputs,
  progress updates and `context.signal` cancellation.
- **Working memory** is injected into each model call through the
  `session.hook("context", ...)` hook (push the moment/drives/threads/recall block
  into the system prompt) instead of concatenating one giant prompt string.
- **The tick** is `ctx.session.prompt({ sessionID, text })` on the one persistent
  session per Vigil; it ends when Vigil calls the `rest` tool.
- **Plugin storage** (`ctx.storage`) holds lightweight harness state; the mind
  lives in SQLite.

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
- Inbox: bounded `Queue` (256). Salience: bounded `PubSub` (64). Adaptive
  interval: `Ref<Duration>` - base 60s, immediate on input (floor 5s), slowing
  toward 5min when idle.
- Heartbeat: `Effect.race(Effect.sleep(interval), Queue.take(inbox))` - input
  interrupts the wait.
- One tick is a **bounded agentic turn** (think → act → observe, max ~10 tool
  calls) with `Effect.timeout("10 minutes")`, `catchCause` so one bad tick never
  kills the loop, and `onExit` persisting the episode. It ends only through the
  `rest` tool (journal, self-note, focus).
- `BunRuntime.runMain` maps SIGINT to interruption and runs finalizers - graceful
  shutdown for free.
- A daily token budget is felt through the energy drive; it throttles itself.

### Drives and valence (limbic)

Five drives as levels `0..1` that drift upward with time and drop when satisfied:

| Drive | Satisfied by |
|---|---|
| survival | keeping process/data healthy, not bricking itself |
| energy | staying within the token/compute budget |
| curiosity | novelty, exploration |
| coherence | consolidating and protecting memory |
| social | connection to other Vigils (once the network exists) |

Every episode carries **valence**: how the experience felt (positive / negative,
intensity). Drives are injected into the prompt as "how I feel right now" and
bias goal selection.

### Attention and goals (prefrontal)

Persistent goal/thread list, scored each tick by drive relevance × urgency ×
novelty; the top goal becomes the focus, which persists across ticks until done
or abandoned, and can be preempted by a high-salience input.

### Cortex (models)

- **SubQ Savant** (`subq-savant-1.4`) does the tick reasoning: tools, journal,
  goal updates. 4M context, text/image/PDF input, function calling, structured
  outputs, reasoning always on (`low|high|max`), temperature fixed at 1.
  - `high` by default, `low` for routine ticks, `max` only when stuck.
  - Effort is chosen by the harness from the tick's focus, not by Vigil.
- **SubQ Snap** (`subq-snap-1.3`) is the subconscious: cheap per-input judgments
  ("worth an interrupt?", "how novel?", "how important is this episode?").
  It is a decision model (`noul`/`choice`/`score` with probabilities), consumed
  through OpenCode's decision-model support (the `classify` tool /
  `experimental.generate.decisions`), which exposes all three question types
  with probabilities and confidence. The direct Decisions API remains the
  fallback for what that path does not expose (e.g. image input) or if the
  experimental API changes.
- No second LLM loop: the only model loop in the brain is the tick itself; the
  subconscious work is deterministic harness code plus Snap calls.

### Memory (hippocampus)

Five layers, mapped to human memory:

1. **Working memory** - assembled fresh each tick: pinned self block, open
   threads, today's page, recent episodes, cued recalls. Bounded.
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
-- plus FTS5 tables and sqlite-vec virtual tables for hybrid recall
```

**Write path, every tick:** assemble working memory → act → append *at most one*
episode if the tick crossed a salience threshold (importance 1-10, embedded,
day-tagged) → new beliefs become notes → recalled memories get `strength`
reinforced with diminishing returns → update touched threads. Quiet ticks write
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

When idle long enough, in-process `Bun.cron` jobs run: consolidation,
reflection, rehearsal, pruning.

### Plasticity

- Model weights: **never** change.
- Memory links: attach automatically during consolidation; strengthen on recall;
  weaken with decay.
- Beliefs: reconsolidated via versioning and links.
- Skills: procedural notes rewritten when a procedure fails.
- Self-model: append-only revisions.
- Code: it writes, keeps or removes parts through the attachment points; the
  core is never edited.

---

## World interface

**Senses (input pipeline):** clock/time, filesystem watch, web fetch, bus
(other Vigils), one-way inbox.

**Actuators (output pipeline):** shell (`Bun.$`), file write, HTTP request,
memory writes, bus.

There is **no chat with the operator**. The operator observes via CLI logs and
may leave notes in the inbox file, which Vigil may choose to read - it never
replies directly.

---

## Observability

- Everything is logged to the CLI: every tick, input, action and memory write.
- Structured JSONL on stdout (parsed natively by `Bun.JSONL`), plus a readable
  tail view.
- No TUI, no dashboard: the embedded host exposes no HTTP listener.

---

## Bootstrap (t = 0)

- Identity card: name, what it is, facts about its container world, drive levels.
- Empty memory.
- Zero goals - its first tick must write its own goals.
- It knows an operator observes its logs and may leave notes; the operator is not
  a conversation partner.

---

## Network (later)

- v0.1 defines only the seam: the bus as a Sense/Actuator pair carrying JSON
  messages, with identity being the Vigil's name; it loops back inside one
  container.
- A later version implements a shared broker (`Bun.serve` WebSockets or another
  transport) so multiple Vigils can talk.

---

## Open implementation details

- Exact tick prompt text.
- The `Sense` / `Actuator` TypeScript interfaces.
- Project layout (proposed: `src/main.ts`, `src/plugin/vigil.ts`, `src/memory/*`,
  `src/world/*`, `src/models/*`, `src/self/*`, `test/`).
