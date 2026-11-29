# Project knowledge

## Objective

Portable global OpenCode engineering configuration plus a dependency-aware
swarm control plane. The current change set removes fixed model pins, makes
unattended swarm execution fail closed, and hardens inter-session messaging.

## Source of truth

- Canonical global config: `global/` in this repository, installed to
  `~/.config/opencode/`.
- Control plane: `swarm/` (`@opencode-swarm/control-plane`, CLI
  `opencode-swarm`).
- Runtime documentation: `docs/swarm-architecture.md`,
  `docs/model-routing.md`, `docs/swarm-operations.md`.

## Current policy

- No model is pinned in agent frontmatter, global config, or the capability
  matrix. The session owner selects models with `/models`, `/agent`, or
  `opencode run --model`.
- `/deep-reason` and `/fast-execute` are prompt shapes only and inherit the
  session model.
- `ui-auto-router` remains the only active global plugin and retains the UI
  quality gates.
- Swarm orchestration is the default execution strategy within the standing
  authority described in `global/AGENTS.md`; destructive, financial,
  credential-related, or externally consequential actions still require their
  existing approval rules.

## Known environment facts

- Package manager: pnpm only.
- Verification entry point: `pnpm -C swarm typecheck && pnpm -C swarm test`.
- Global config validator:
  `python3 ~/.config/opencode/scripts/verify-engineering-system.py`.
- GitHub remote: `origin` → `zacjactech/opencode-agent-system`, branch `main`.
