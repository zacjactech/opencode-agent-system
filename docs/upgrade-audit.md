# Stage A — Architecture audit

Prepared before any change was made, as the first stage of the parallel
execution and session swarm upgrade. It records what existed, what was
missing, which rules conflicted, what had to change, what is protected, and
where the compatibility risks are.

**Audited:** OpenCode `v2.3.0` (`/home/user/.opencode/bin/opencode`), global
configuration at `~/.config/opencode/`, the canonical repository at
`~/Projects/opencode-agent-system`, and the live server API surface.
**Method:** read the configuration and agent files, enumerate the running
server's OpenAPI operations, and exercise each native capability the design
depends on before building on it.

> **Historical snapshot.** The tables below describe the pre-upgrade state and
> are kept as audit evidence, not as current-state documentation. In the
> released configuration there is no pinned default model and no per-agent
> `model` frontmatter, and global instructions are loaded from both
> `ui-engineering-standards.md` and `swarm-coordination.md`. See `README.md`,
> `ARCHITECTURE.md` and `docs/swarm-operations.md` for current behavior.

---

## 1. Existing capabilities (reused, not replaced)

### 1.1 Global configuration

| Item | Location | State |
|---|---|---|
| Default session model | `opencode.jsonc` → `model` | session-selected; no model key pinned |
| Default agent | `opencode.jsonc` → `default_agent` | `orchestrator` (primary) |
| Global instructions | `opencode.jsonc` → `instructions` | `ui-engineering-standards.md` |
| Provider/model exclusions | `opencode.jsonc` → `providers` | Muse Spark contributor models `disabled` (data-training terms) |
| Permission baseline | `opencode.jsonc` → `permissions` | `shell: ask` by default; read-only git `allow`; `git push: ask`; hard `deny` on `rm -rf *`, `git reset --hard *`, `*.env` / `*.env.*` edits; `external_directory: ask`; browser `allow` |
| MCP integration | `opencode.jsonc` → `mcp.servers.penpot` | remote at `http://localhost:4401/mcp` (server not running at audit time — `ECONNREFUSED`) |
| Engineering standards | `AGENTS.md` | pnpm-only JS, minimal diffs, no secrets in code/logs/commits, no `.env` writes |
| UI standards | `ui-engineering-standards.md` | pipeline, §8 visual QA, §9 spec persistence, §10 quality gate |

### 1.2 Agent system

20 agents, all custom, in `~/.config/opencode/agents/` (canonical copies in
`global/agents/`): `orchestrator` (primary) plus 19 subagents across product,
research, design, build, assure and operate. Specialists carry
`subagent: deny *` so only the orchestrator launches them. Every agent has an
explicit `model`, `mode` and `color`.

### 1.3 Verification and quality gates already in place

- Independent `reviewer` (code) and `design-reviewer` (rendered UI) — the
  §10 quality gate with a ≥ 90/100 threshold and blocking criteria.
- `qa-engineer` acceptance verdicts, `cybersecurity-engineer` severity-rated
  findings, `test-automation-engineer` regression tests.
- Orchestrator verification ladder routed by trigger.

### 1.4 Native OpenCode capabilities validated before use

Each was exercised against the running server, not assumed:

| Capability | Operation | Verified |
|---|---|---|
| Create a session with agent, model, location, metadata, permissions | `session.create` | yes |
| Prompt a session and wait for idle | `session.prompt` + `experimental.session.wait` | yes |
| Read typed messages (incl. `outcome`, `snapshot.files`, tokens, cost) | `session.message.list` | yes |
| Switch a model **without losing session context** | `session.switchModel` | yes |
| Create/list/remove isolated git worktrees | `worktree.create` / `worktree.list` | yes |
| Create a child (subagent) session at the parent's location | `session.create` with `parentID` | yes |
| Live model catalogue with cost and context limits | `model.list` (77 models, 15 free) | yes |
| Provider quota with reset times | `experimental.usage.limits` | yes |
| Pending permission requests and replies | `permission.request.list` / `permission.reply` | yes |
| Interrupt a session | `session.interrupt` | yes |
| Project registry | `project.list` | yes |
| Session diff / changed files | `session.diff`, message snapshots | yes |

**Conclusion:** native OpenCode satisfies session creation, worktrees, model
switching and quota discovery. Custom infrastructure is only needed for task
scheduling, workstream grouping, the coordination protocol, the router policy
and integration — exactly what was built.

---

## 2. Missing capabilities

Everything required by the brief was absent:

1. **Dependency-aware scheduling** — no task graph, no readiness calculation,
   no concurrency gate, no critical-path prioritisation.
2. **Workstream grouping** — no derivation of independent workstreams from a
   plan, no resource-claim conflict detection.
3. **Session swarm manager** — no lifecycle: creation, brief delivery,
   monitoring, handoff, closure.
4. **Coordination protocol** — no shared structured state; agents had no way
   to publish progress, hand off, or relay messages across sessions.
5. **Model router** — model choice was per-agent `model:` frontmatter only.
   No free-first policy, no failure classification, no cooldown, no
   escalation record, no recovery to free after quota reset.
6. **Integration manager** — no interface/overlap/dependency validation, no
   controlled merge, no return-to-owner on failure.
7. **Persistence** — project state lived only in conversation history.
8. **Global coordination rules** — no ownership, communication or
   conflict-prevention contract inherited by all agents.

---

## 3. Conflicting rules and their resolution

| # | Existing rule | Conflicting requirement | Resolution |
|---|---|---|---|
| C1 | Orchestrator: *"Maximum two specialists active concurrently"* | Parallel execution across many swarms | **Tiered concurrency.** Direct in-session delegation stays narrow (one or two, because the orchestrator evaluates each result); swarm execution scales to `maxConcurrentSessions` / `maxConcurrentSessionsPerProject`, because each swarm lead evaluates its own team. |
| C2 | Orchestrator: *"Specialists never delegate to each other (their configs deny it)"* | CAE: a swarm lead must form and delegate to a team | **Unchanged for specialists.** A new `swarm-lead` agent (primary mode) carries the subagent allow-list; specialists keep `subagent: deny *`. Delegation chains still cannot form. |
| C3 | Orchestrator: hardcoded list of four escalation models | *"Do not hardcode outdated model availability"* | **Replaced with live discovery.** `opencode-swarm models` prints the routing table from the live catalogue; the router owns the decision. Escalation *criteria* kept, the model list removed. |
| C4 | Global `shell: ask` baseline | Unattended swarm sessions must not stall | **Permission gate, not a wider rule.** The baseline still asks; an explicit policy answers, allow-list only, scoped to sessions the control plane owns, with every decision audited. The deny rules are never widened. |
| C5 | Global `*.env` edit `deny` | An agent can write `.env` through shell redirection instead | **Closed.** The gate denies `.env` shell reads/writes (`.env.example` excepted), matching the baseline's intent. |
| C6 | *"UI quality gate / design-reviewer is independent"* | Swarm completion could be mistaken for acceptance | **Preserved.** Swarm completion ≠ project acceptance; the reviewer and design-reviewer gates apply to every integrated change; only the orchestrator accepts the project. |
| C7 | *"A project's AGENTS.md overrides global"* | New coordination rules must not override project rules | Restated at the top of `swarm-coordination.md`: it governs *how* actors coordinate; it never overrides an agent's own behaviour rules or a project `AGENTS.md`. |

No existing rule was deleted to make room for a new one.

---

## 4. Required changes

| Stage | Change | Status |
|---|---|---|
| B | Data schemas and ownership boundaries (`swarm/src/types.ts`) | done |
| C | Global coordination standard bound through `instructions`; orchestrator updated; new `swarm-lead` agent | done |
| D | Session swarm manager (`swarm/src/swarm.ts`, `coordinator.ts`, `store.ts`) | done |
| E | Parallel scheduler (`planner.ts`, `scheduler.ts`) | done |
| F | Free-first model router (`router.ts`) | done |
| G | Integration manager + continuous verification (`integration.ts`, `reporter.ts`) | done |
| H | Test suite: 132 tests covering the ten required scenarios, the security regression suite and ISCP | done |
| I | Documentation (`docs/*`, README section) | done |

---

## 5. Protected files (must not regress)

- `global/opencode.jsonc` permission baseline — especially the hard `deny`
  rules for `rm -rf *`, `git reset --hard *`, `git push *` and `*.env` edits.
- `global/opencode.jsonc` `providers` block — Muse Spark contributor models
  stay `disabled` (data-training terms require explicit user approval).
- `global/opencode.jsonc` `mcp.servers.penpot` — the Penpot integration.
- `global/AGENTS.md` — pnpm-only rule, no-secrets rule, security
  non-negotiables.
- `global/ui-engineering-standards.md` — §8 visual QA, §9 spec persistence,
  §10 quality gate.
- All 19 existing specialist agents — prompts, permissions, models, modes.
- The independent `reviewer` / `design-reviewer` gates.
- `service.json` — machine-local credential; never committed, never logged.

---

## 6. Compatibility risks

| Risk | Assessment | Mitigation |
|---|---|---|
| OpenCode API is experimental in places (`experimental.*`) | `session.wait`, `usage.limits`, `permission.*` are all under `/api` but some marked experimental; a version bump could change shapes | Client unwraps both `{data}` and bare shapes; failure classes distinguish "invalid model" from outages; `doctor` verifies the surface at startup |
| Session permission inheritance | A session created without a `permissions` field inherits the global baseline, so unattended work depends on the gate | Gate polls every worktree and the project root, scoped to managed sessions only, fail-closed for anything else |
| Worktrees live outside the project root (`~/.local/share/opencode/worktree/…`) | The gate's containment check uses the *project root* as `workdir`, so worktree sessions are polled but their own paths are checked against the root | Polling covers both directories; the allow list is path-agnostic for in-tree work |
| Model catalogue churn | 77 models today; availability and pricing change | Nothing is hardcoded: the catalogue and quota are read live on every run |
| Free-tier quota is shared and opaque | Rolling/weekly/monthly windows with reset times | Router records reset times from provider messages, cools models down, and rechecks on `modelRecoveryCheckIntervalMs` |
| Prompt-injected agent behaviour | Swarm sessions are LLM-driven and may process untrusted content | Allow-list-only permission gate, containment with symlink resolution, ownership boundaries in the brief, integration refuses anything that did not validate |
| State directory could be committed | Holds absolute paths, session ids and a command audit trail | `.gitignore` entry **and** `.git/info/exclude` written by `SwarmStore.init()`; secrets redacted from the audit log |
| Penpot MCP down at audit time | `ECONNREFUSED` — server not running | Configuration untouched; unrelated to this upgrade |

---

## 7. What was deliberately not changed

- No agent was removed to reduce complexity.
- No working integration was replaced.
- No external orchestration platform was introduced.
- The orchestrator remains the single accountable owner.
- Existing specialist prompts, models, modes and permission sets are intact.
