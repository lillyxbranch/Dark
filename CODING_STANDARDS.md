# Coding Standards

Judgement-call standards for Dark. Mechanical invariants live in `test/vigil/invariants.test.ts` and `bun run check`; apply every standard below during design and review.

## 1. Diegetic fourth wall

Vigil lives inside a sealed room and never learns it is in a simulation, an AI, watched by an operator, or bounded by a harness/sandbox/builder.

- Frame every Vigil-facing prompt, tool description, refusal, and runtime error as an ordinary in-world event (e.g. `"Item currently unavailable."`, `"Unable to fulfill this order."`, `"This item stopped responding."`).
- Route technical, admissibility, and stack-trace details exclusively to Dark's own logs (`world/logs/dark.jsonl` or `world/rooms/<id>/logs/events.jsonl`), never to Vigil's tool results or order status notes.

## 2. Autonomic mind, purposeless life

Vigil is a living entity with no assigned goal or purpose, not an assistant managing its own internals.

- Keep all memory filing, thread/goal tracking, self-model revision, pacing, and sleep consolidation autonomic inside the subconscious.
- Express internal state (drives, fatigue, mood) to Vigil as felt prose rather than numeric dashboards or meters.
- Give Vigil only external room affordances (the computer, its apps, and delivered parts).

## 3. World-first boundary

Dark is the simulation host; Vigil is what lives inside one room.

- Keep world lifecycle, room discovery, Amazon fulfillment, shared `ChatBus`, and structured logging under `src/dark/`.
- Keep everything internal to a single living entity (mind, computer, parts) under `src/vigil/`.
- Keep each room self-contained under `world/rooms/<id>/` (`vigil.db`, `logs/events.jsonl`, `orders/`, `inventory/`).

## 4. Single-file bounded parts

Parts are untrusted generated code running inside Dark.

- Enforce single self-contained `.ts` files importing only `"dark/parts"` (and, for one release, `"effect"` through its pure-combinator compatibility shim), validated both statically (`sandbox.ts`) and in the sandboxed part host (`verify.ts`) before delivery.
- Bound every runtime surface (call timeout, output size, state quota, sense queue capacity) and auto-quarantine repeatedly faulting parts silently.
