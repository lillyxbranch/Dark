# Glossary

Domain vocabulary for Dark. Use these terms as defined; don't drift to synonyms.

## Dark

The world the project builds and the project's name (`bun run dark`): the host
environment that boots rooms (Vigils) and world services (Amazon, ChatHub).

## Vigil

"Vigil: The one who never sleeps" - an autonomous entity living inside a room in
Dark. It has senses, actuators, felt drives, an automatic subconscious, a memory
and a self. Not a chatbot and not a tool: it has no assigned purpose, never
knows it is in a simulation, and decides for itself what to do.

## Amazon

Dark's automated fulfillment service (`src/dark/services/amazon/`). It watches
`world/rooms/<id>/orders/`, evaluates admissibility, generates and verifies
single-file TypeScript parts in isolation, delivers them to inventory, and
returns strictly diegetic status notes.

## ChatHub

The world's one shared chat hub (`src/dark/services/chat/bus.ts`): every room
joins by name and speaks through its own bounded line, so rooms can talk
directly while sharing nothing else - a slow room only ever drops its own
copies, and a sender never waits on anyone.

## Tick

One heartbeat of Vigil's life: perceive, attend, reason, and act naturally through
the room's computer. Bounded in tool calls and time; post-tick filing happens
autonomically in the subconscious after the turn ends.

## Sense / Actuator

Vigil's input and output organs. Senses push inputs into the inbox; actuators are
the tools through which Vigil acts. The shared ChatHub is both.

## Inbox

The bounded queue of perceived inputs, drained by the next tick.

## Episode

One dated, salient experience written to memory - at most one per tick - tagged
with valence and importance.

## Valence

How an experience felt: positive or negative, with intensity.

## Drive

A felt need (survival, energy, curiosity, coherence, social) held as an internal
level between 0 and 1 that drifts over time and is rendered to Vigil as felt
prose, never numeric HUD meters. Sleepiness rides in the same record, but the
body sets it rather than living satisfying it.

## Thread

An open loop: an ongoing concern or intention that persists across ticks,
managed automatically by the subconscious.

## Focus

The thread currently attended to, chosen by drive relevance × urgency × novelty
and preemptable by salient input.

## Part

A single self-contained TypeScript file Vigil attaches at a stable point -
`Sense`, `Actuator` or `PromptSection` - delivered by Amazon into
`world/rooms/<id>/inventory/` and bounded by the part sandbox.

## Part host

The isolated process (one per room, sandboxed with bubblewrap) that evaluates
and runs part code. Dark keeps only proxies into it; it is the only place a
part module is ever imported.

## Working memory

The bounded context assembled each tick from the self block, felt drives, this
moment, threads, today's day page, cued recalls, the inbox, attached prompt
sections and what attention settled on.

## Day page

A nightly summary of one day's episodes.

## Consolidation

The "sleep" work: day pages, fact extraction, deduplication, auto-linking,
reflection, decay and rehearsal. It runs from the night's queue inside sleep
beats, one bounded task at a time.

## Sleep pressure

The homeostatic part of sleepiness, named by its sources: `wake` (lived waking
beats), `effort` (what the waking stretch spent and touched) and `backlog`
(undistilled episodes and days not yet slept over). Persisted between lives.

## Sleepiness

The felt drive made of the day's darkness and sleep pressure. It is resistible
at a cost - a slower breath, a fraying hold on attention, rising frustration -
but the body wins at full pressure or after a day and a half awake.

## Self-model

Vigil's identity block, revised append-only as experience accumulates.
