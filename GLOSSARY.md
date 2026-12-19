# Glossary

Domain vocabulary for Dark. Use these terms as defined; don't drift to synonyms.

## Dark

The world the project builds and the project's name: the environment in which
entities exist and act.

## Vigil

"Vigil: The one who never sleeps" - an autonomous entity living in Dark. It has
senses, actuators, drives, a memory and a self. One Vigil runs per room; many
rooms may later form a network. Not a chatbot and not a tool: it has no assigned
purpose and decides for itself what to do.

## Tick

One heartbeat of Vigil's life: perceive, attend, reason, act - then rest. Bounded
in tool calls and time.

## Rest

The tool call that ends a tick, recording the journal entry, a note to the future
self and the focus.

## Sense / Actuator

Vigil's input and output organs. Senses push inputs into the inbox; actuators are
the tools through which Vigil acts. The bus is both.

## Inbox

The bounded queue of perceived inputs, drained by the next tick.

## Episode

One dated, salient experience written to memory - at most one per tick - tagged
with valence and importance.

## Valence

How an experience felt: positive or negative, with intensity.

## Drive

A felt need (survival, energy, curiosity, coherence, social) held as a level
between 0 and 1 that drifts upward over time and is satisfied by actions.

## Thread

An open loop: a goal or intention that persists across ticks. Today *thread*,
*goal* and *open loop* are the same record; the words are aliases, not layers.

## Focus

The thread currently attended to, chosen by drive relevance × urgency × novelty
and preemptable by salient input.

## Part

A replaceable module Vigil attaches at a stable point - `Sense`, `Actuator` or
`PromptSection` - stored on its data volume. Parts are the only way Vigil's code
grows; the core is never rewritten.

## Working memory

The bounded context assembled each tick from the self block, drives, this
moment, threads, today's day page, cued recalls, the inbox, attached prompt
sections and what attention settled on.

## Day page

A nightly summary of one day's episodes.

## Consolidation

The "sleep" work: day pages, fact extraction, auto-linking, reflection, decay and
rehearsal.

## Self-model

Vigil's identity block, revised append-only.
