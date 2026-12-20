# Quality-first constraint

On 2026-12-20 the user stated, in a session with the EA agent: any change to Dark/Vigil must only improve quality. An optimization that saves tokens at the cost of quality is rejected; if the underlying concern matters, it must be reworked into a quality-neutral or quality-improving form.

Consequences for triage:

- Cost-motivated fixes from the simulation review (prompt cache keys, `max_tokens` caps, deduplicating LLM calls) are not applied on cost grounds alone.
- When a fix trades behavior for cost, bring it to the user as a decision instead of applying it.
- Cheaper is a non-goal unless quality is unchanged or better.

Sources: the 2026-12-20 simulation review (kept outside the repo).

