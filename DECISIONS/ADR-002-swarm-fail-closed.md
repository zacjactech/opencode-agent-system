# ADR-002: Fail-closed swarm execution

## Status

Accepted, 2026-11-29.

## Context

An independent review found that shell chaining, plan-supplied verification
commands, self-declared ISCP identities, and failed integrations could bypass
the intended safety boundary or be reported as success.

## Decision

- `permission.ts` is the single permission boundary: shell commands are
  allow-list only and never compound; argv is tokenized for executable-code
  guards (inline interpreter flags in any position, `find` execution
  predicates, `sed` execution scripts); paths are contained against every
  managed root with symlink-safe resolution.
- Plan files are untrusted input. `buildPlan()` validates `root` and
  `verification`; integration re-validates every verification command.
- ISCP senders must present the token issued at registration, and registration
  checks the OpenCode session's project and directory. Registry state is one
  file per session to avoid lost updates across processes.
- All persisted message content, including key-aware structured `data`, is
  redacted. `SwarmStore` redacts every JSONL sink centrally, so audit details,
  provider errors and routing decisions cannot persist credentials verbatim.
- Integrations that fail block the swarm; the run loop exits `1` when any task
  or swarm is failed/blocked.

## Consequences

- More commands are rejected than before; policy extensions must be explicit.
- Users see honest non-zero exits for failed or incomplete swarms.
- Regression tests cover each previously verified bypass.
