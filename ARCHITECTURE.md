# Architecture summary

## Global configuration layer

`global/opencode.jsonc` and `global/agents/*.md` define permissions, global
instructions, and specialist roles. No `model` key remains in this layer;
model choice belongs to the session owner. The only active plugin is
`ui-auto-router`, which enforces the UI pipeline and gate artifacts.

## Swarm control plane

`swarm/src/` contains:

- `cli.ts` — command surface, plan parsing, run loop, ISCP CLI, honest exit
  status.
- `planner.ts` / `scheduler.ts` — workstream derivation, dependency and
  concurrency scheduling.
- `router.ts` — live model discovery, free-first routing, terminal `no-route`
  decision.
- `swarm.ts` — session launch, monitoring, recovery, worktree ownership.
- `permission.ts` — single security boundary for unattended permission
  decisions; allow-list shell policy and path containment.
- `integration.ts` — ownership/contract validation, gated verification
  commands, local branch integration.
- `iscp.ts` — durable inter-session message bus with sender tokens, redaction,
  and per-session registry files.
- `coordinator.ts` / `reporter.ts` — brief/handoff contract and project report.

## Security boundaries

- Plan files are untrusted: `root` and `verification` values are validated
  before use; verification commands are re-checked against the permission
  policy before execution.
- Permission requests are allow-list only, never compound, and tokenized argv
  is checked for inline interpreter code, `find` execution predicates and
  `sed` execution scripts. Containment is checked against every managed
  directory with realpath/symlink resolution.
- ISCP registration checks that the named OpenCode session exists in the
  project; sends require the registration token at the CLI boundary. Message
  content is redacted, including key-aware structured data.
- `SwarmStore` redacts every JSONL sink centrally, so audit details, provider
  errors and routing decisions cannot persist credentials verbatim.
- Routing never invents a model. If no discovered model is usable, the swarm
  is blocked and the run exits non-zero.

See `docs/swarm-architecture.md` for the full contract.
