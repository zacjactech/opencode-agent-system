# ADR-001: No pinned models

## Status

Accepted, 2026-11-29.

## Context

Earlier global and swarm routing assigned fixed model IDs to agents and the
default session. That conflicted with the requirement that model choice stays
with the session owner and with the live, free-first router.

## Decision

- Remove every `model:` frontmatter entry from `global/agents/*.md`.
- Remove the `model` key from `global/opencode.jsonc`.
- Remove the model column from the README capability matrix and all permanent
  escalation assignments.
- Remove the router's hardcoded last-resort model. `route()` returns
  `available: false` with no `selected` model when nothing is routable, and
  `startSwarm()` blocks rather than launching.

Model selection is explicit at session start (`/models`, `/agent`,
`opencode run --model`) or produced by the live router. Prompt-shape commands
inherit the session model.

## Consequences

- No published configuration can silently select a stale or unverified model.
- Empty or unusable catalogues are visible failures, not hidden fallbacks.
- Usage-window provider labels are configurable via `SwarmConfig.usageProviderId`
  instead of being hardcoded.
