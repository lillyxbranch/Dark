# Vigil: body and time design (2026-12-21)

Status: agreed design, not yet implemented. Evidence and stress test: [research report](../research/2026-12-21-vigil-time-sleep-continuity.md) (Parts I-III).

On 2026-12-21 the existing Amazon fulfillment service was turned off by default (`--amazon` turns it on, commit `fa0f624`); its code is kept untouched for the future shop.

## Locked decisions (2026-12-21)

- **The body is fixed.** Organs: eyes (light, color), ears (sound), skin (touch, temperature), hands (the computer and objects), interoception (drives), proprioception (attention). Delivered things never replace an organ.
- **Amazon is an online shop for worldly things** (clothes, calculator, abacus, ball, mirror, puzzle box, seed...). Objects are declarative state machines with a look, verbs, state, consequences and history; they can be worn, held or placed. Stock is a world fact; the 3 orders/day quota stays. No generated-code parts delivered to the body.
- **Life memory is deleted outright when stale** (user decision); chat transcripts too.
- **A second room is enabled** so chat is a real channel.
- **Quality-first** applies to every change: [quality-first](../preferences/quality-first.md).

## Time

- 48 beats = one day; every time constant is a fraction of the day, never a wall-minute literal.
- Every beat renders time **qualitatively and freshly**: light phase and fuzzy elapsedness - never counters or timestamps in prose.
- **Clock on demand**: exact time only by deliberately consulting the in-world clock; the agent's estimate is a fallible belief the clock corrects.
- **One day boundary**: dawn is the only rollover (budget resets); dusk is a rendered cue only.
- **Circadian phase** is a pure function of the local beat, rendered as room light.

## Sleep

- **Homeostatic pressure S** = named components (`wake + effort + backlog`), persisted, updated once per beat.
- **Sleepiness drive** = circadian + S: felt and resistible (costs in pace and drives); the body wins at `S >= 1` or after ~1.5 days awake.
- **Sleep beats** reserve a consolidation budget, hold the inbox, and run: day-page close, extraction, dedup, linking, reflection, decay/rehearsal. Wake at the lower threshold or day rollover.
- **No wall-clock cron** for sleep or maintenance.

## Body and senses

- Sense fidelity is an organ property; senses transduce to words at the boundary and never expose physics or harness data.
- Objects (and clothes) are the shop's goods; the body schema itself does not change.

## Continuity

- Content-level only: retention tail (day page, notes) + protention horizon (threads, pending orders).
- No dream/NREM theatre, no continuous background thought.

## Dropped

30-minute fixed day; dream notes; shorter Amazon cooldown; literal continuous experience; objects as generated code.
