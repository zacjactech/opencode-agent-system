# Quality report

## Scope

Pre-release verification and publication of the `opencode-agent-system`
change set: removal of fixed model pins, fail-closed swarm routing and
execution, a hardened permission boundary, ISCP authentication/redaction,
run-loop and integration correctness, and documentation consistency.

## Implemented

- Removed every `model:` frontmatter pin from `global/agents/*.md` and the
  `model` key from `global/opencode.jsonc`. Model choice stays with the session
  owner (`/models`, `/agent`, `opencode run --model`) or the live free-first
  router.
- Replaced the router's hardcoded fallback with an explicit `no-route`
  decision; `startSwarm()` blocks instead of launching and model switching
  defers rather than inventing a target. `usageProviderId` is configurable.
- Hardened `swarm/src/permission.ts` into a narrow, argv-level allow list:
  no arbitrary interpreter/script execution, no package-manager wrappers
  (`exec`, `dlx`, arbitrary `run`, `dev`, `start`, `publish`), no network git,
  recursive inline-code/wrapper detection, compound-command rejection, and
  realpath/symlink containment for relative paths, flag operands, redirection
  targets and every managed root. Coordination state is protected for the
  configured `stateDir`, including custom names.
- Built an ISCP trust boundary: per-session registration secrets and rotated
  tokens, unconditional sender and recipient acknowledgement authentication,
  restricted identifiers and content redaction, managed-session denial of
  `iscp register|ack`, and rejection of third-party ACK settlement.
- Made run execution honest: blocked/failed/unresolved handoffs terminate the
  swarm instead of waiting for the time budget; tasks complete only after
  successful integration; failed integrations reset staged review tasks with
  blockers; already-merged swarms are not re-integrated.
- Validated untrusted inputs: plan shape (fresh and persisted), plan roots and
  verification commands, `--max-minutes`, `--config`, `report --out`, and
  `stateDir`. Verification commands are re-checked immediately before
  execution.
- Updated README, architecture/operations/model-routing docs, ADRs and the
  historical audit note to match released behavior.

## Verification commands and evidence

Run from `/home/keyral/Projects/opencode-agent-system` unless noted. All
results below were re-run by the orchestrator after the final code patch.

| Gate | Command | Result |
|---|---|---|
| Typecheck | `pnpm -C swarm typecheck` | `$ tsc --noEmit`, exit 0, clean |
| Unit/integration tests | `pnpm -C swarm test` | `132 tests`, `132 pass`, `0 fail`, exit 0 |
| Global config validator | `python3 ~/.config/opencode/scripts/verify-engineering-system.py` | `PASS: 11 agents, 14 commands, 16 engineering skills, no pinned models`, exit 0 |
| Production dependency audit | `pnpm -C swarm audit --prod` | `No known vulnerabilities found`, exit 0 |
| Whitespace | `git diff --check && git diff --cached --check` | exit 0, clean |
| Secret-like literals | repository scan of pending files (excluding tests) | `NONE` |
| Model pins | repository scan of source/global/root docs | `NONE` |
| Stale counts/docs | repository scan for old test counts and pending-verdict claims | `NONE` after final report update |

## Independent review

- Code review: **ship-with-nits** (final independent pass). All prior blockers
  and the integration-idempotency finding are closed; nits are limited to
  publish-facing evidence text and the disclosed mock-backed delivery caveat.
- Security review: **approved-with-nits** (final independent pass). All prior
  `BLOCKED` findings, the three follow-up bypasses and the final archive
  transform/extraction escape are closed; targeted exploit probes were re-run.
  The reviewer confirmed no real secret material and no newly introduced unsafe
  effective permission grant would be published by this push. Nits are
  documented below and do not block release.

## Partially implemented / not verified

- ISCP delivery and live OpenCode session behavior are covered by the
  mock-backed test suite; a live server delivery run was not repeated for the
  final revision.
- Operators using a custom `stateDir` must add it to the project's
  `.gitignore`; `doctor` warns, but does not edit files.
- Legacy ISCP registry records without `registrationSecret` fail closed on
  CLI re-registration; no backfill is provided.
- Approving `node --test <contained file>` and `pnpm test|install` still runs
  repository/dependency code by design; this is now documented explicitly as
  auditable verification input.

## Not implemented

Nothing in the requested scope is intentionally omitted.

## Authorization

The user explicitly authorized committing the pending work and pushing it to
`origin/main`. Publication remains gated on the final independent review
verdicts recorded above.
