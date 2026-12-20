# Remediation campaign (started 2026-12-20)

The 2026-12-20 simulation review is being acted on in phases P0 -> P3.

- Spec: [2026-12-20-dark-simulation-remediation.md](../specs/2026-12-20-dark-simulation-remediation.md) - 64 work items W1-W64, coverage ledger at the end.
- Tickets: `.scratch/dark-simulation-remediation/issues/` (gitignored), published as GitHub issues in `lillyxbranch/Dark`.
- Integration branch: `remediation/dark-simulation-2026-12-20`, created 2026-12-20 from `Dark@c03fce2`, checked out in an opencode worktree - not the main checkout, which holds uncommitted user changes.
- Hard constraint: [Quality-first](../preferences/quality-first.md).
- Decision resolutions: recorded in the spec's Further Notes ("Resolved (2026-12-20)").

## Log (dated, append-only)

- 2026-12-20: baseline test reds at `c03fce2`: `test/dark/amazon.test.ts:137` (attempt 3 vs expected 2) and `test/vigil/body/parts.test.ts:398` (`dark/parts` runtime load). A merge gate is red only if it adds failures beyond these.
- 2026-12-20: W1 merged (`7ca519c`) - the filer sees tool inputs. W7 queued next - per-room chat broadcast hub.
- 2026-12-20: all 64 tickets published as GitHub issues #16-#79 (map: `.scratch/dark-simulation-remediation/issue-map.md`).
- 2026-12-20: P0 phase complete - W1-W8 merged into the integration branch (tip `da45683`): 500 tests pass, 0 fail. The two early "baseline reds" (amazon attempt count, parts runtime load) were environment flakes: `/tmp` is quota-constrained, so tests run as `TMPDIR="$PWD/.scratch" bun test`.
- 2026-12-20: P1 frontier opened: W9, W11, W12, W14, W15, W20 (no dependencies).
- 2026-12-20: all 12 P1 items in flight (W9 merged; W10-W20 implemented in parallel worktrees).
- 2026-12-20: user set the campaign merge policy: (a) batched mergers - one merger session merges every finished branch in sequence; (b) per-merge gate is typecheck + the test files affected by that branch's diff, full suite only at phase boundaries; (c) the frontier stays saturated - implementers launch as soon as blockers clear; (d) no waiting on CI - the integration branch is pushed once at the end of P1.
- 2026-12-20: P1 phase complete - W9-W20 merged (tip `7511004`): full suite 609 pass, 2 skip (ONNX model absent), 0 fail. Integration branch pushed to `origin` at the end of P1, per policy.
- 2026-12-20: P2 frontier opened - 25 of 30 ready; W23, W41, W48, W49 wait on P2 items and W36 on P3's W51.
- 2026-12-20: provider concurrency cap discovered: `subq-savant-1.4` allows 10 concurrent requests per org (Start tier). Running more subagents than that makes some fail with a rate-limit error (W30 failed this way and must be relaunched). Keep at most ~10 subagents in flight; relaunch failed ones as slots free.
- 2026-12-20: P2 phase complete - all 30 items merged (tip `9ca4210`): full suite 733 pass, 2 skip, 0 fail.
- 2026-12-20: P3 phase opened - W51-W64 plus W36 (unblocked by W51).
- 2026-12-20: P3 phase complete - all 64 work items merged (tip `0d4050b`): final full suite 769 pass, 2 skip, 0 fail. W36 ran last, after W51.
- 2026-12-20: code review over `c03fce2..0d4050b` (176 commits) started on the integration branch, both axes (Standards, Spec).
- 2026-12-21: code review complete. Standards: no hard violations; fixed the drifted recall retention formula, duplicated helpers (`writeJsonAtomic`, `pad`, `DAY_MS`, 24KB cap, fd constants), SDK export surface now derived, docs drift. Spec: all 64 items present, no scope creep; fixed the part sandbox exposing the host filesystem read-only (operator surfaces masked) and the unmasked data dir; added the opt-in `hardStop` config. Fixes merged (`e0485fa`). Final gate: 780 pass, 2 skip, 0 fail. Integration branch `e0485fa` pushed to origin (the first push attempt failed on a transient network error).
- 2026-12-21: close-out - the user's pre-campaign local edits were reviewed, and only the quality-improving ones were ported (`d3d4b61`); the rest were dropped with a backup patch in `.scratch/` (gitignored). `main` was fast-forwarded to `d3d4b61` and pushed; the campaign branch was deleted locally and on origin; all worktrees were removed. This wiki was committed at `44bc160`.
