# Swarm control plane — architecture

Scope: the `swarm/` package (`@opencode-swarm/control-plane`, CLI
`opencode-swarm`) — dependency-aware parallel execution, session swarms,
free-first model routing, unattended permission gating and direct
inter-session messaging (ISCP) on top of the native OpenCode v2 HTTP API.

Last verified: 2026-11-29 against the source in `swarm/src/` and the 132
tests in `swarm/test/` (`pnpm run typecheck` clean, `pnpm test` →
132 pass / 0 fail). Baseline CLI exit codes were previously verified live
against an OpenCode server v2.3.0 (see [operations](swarm-operations.md));
the latest security/auth and run-loop changes are test-verified only. Behaviour
not covered by tests is called out under
[Known limits](#known-limits--not-yet-verified-live).

Companion documents: [model routing](model-routing.md),
[operations runbook](swarm-operations.md).

## Components

| Module | Responsibility |
|---|---|
| `src/types.ts` | All data contracts (`Task`, `Workstream`, `SwarmRuntime`, `RoutingDecision`, `SwarmConfig`, `SwarmReport`, `HandoffReport`, `RuntimeState`, …) and `DEFAULT_CONFIG`. |
| `src/cli.ts` | The `opencode-swarm` command surface (`doctor`, `plan`, `run`, `status`, `report`, `models`, `recover`, `iscp <sub>`) and the monitor loop that drives a plan to completion. |
| `src/planner.ts` | `analyzePlan`: workstream grouping (union-find), resource-claim conflicts, cycle detection, missing/duplicate dependency detection, cross-workstream dependencies; `criticalPathLengths` (distance-to-sink) for scheduling order. |
| `src/scheduler.ts` | Task state machine (`planned → ready → running → …`), readiness recomputation, exclusive task claims, concurrency gates (`canStartSession`, `saturatedProviders`), status counts. |
| `src/router.ts` | `ModelRouter`: live catalogue, free-first routing, suitability scoring, failure classification → cooldowns, paid-escalation decision, free-model recovery. |
| `src/swarm.ts` | `SwarmManager`: swarm derivation (`planSwarms`), session launch (`startSwarm`: model route → worktree → session → ISCP registration → brief → first prompt), monitoring (`monitor`, `collectReports`, `detectFailure`, `detectInterruption`, `resumeSession`, `handleFailure`), handoff collection, closure. Also `classifyProviderError`, `extractResetTime`, `saturatedProviders`. Permission decisions live in `src/permission.ts`. |
| `src/coordinator.ts` | The coordination protocol: `renderBrief` (execution brief), report/handoff field contracts, fence markers, normalisers for agent-produced JSON (`normalizeReport`, `normalizeHandoff`, `parseReport`) and `applyHandoff` task-state advancement. |
| `src/iscp.ts` | `InterSessionBus`: durable inter-session messaging — project-scoped session registry, idempotent send, queued delivery with bounded retry, acknowledgement and correlation, health (stalls, deadlocks). CLI surface `opencode-swarm iscp …`. |
| `src/integration.ts` | `IntegrationManager`: five-step validation (ownership, overlap, dependency changes, contract compatibility, verification commands) and the git merge into the integration branch; conflicts are never resolved automatically. |
| `src/store.ts` | `SwarmStore`: persistent state under `<projectRoot>/.opencode-swarm/<projectId>/` — atomic JSON writes, append-only JSONL audit logs, per-swarm brief/report/handoff files. ISCP messages live under `<stateDir>/iscp/`. |
| `src/reporter.ts` | `renderProjectReport`: the markdown project execution report. |
| `src/ocapi.ts` | `OpenCodeClient`: typed OpenCode v2 HTTP client (sessions, prompting with `steer`/`queue` delivery, model switch, worktrees, permission request/reply, message reads, live model catalogue, usage limits) plus HTTP-level failure classification (`classifyFailure`) and server/password discovery. |

Everything the control plane persists is described by `src/types.ts`;
conversation history is never the source of truth.

## Data flow: plan → workstreams → swarms → integration → report

```
 plan.json (external input)
    │  opencode-swarm plan <plan.json>          [requires a reachable OpenCode server;
    │                                             registers the project if it has no id yet]
    ▼
 buildPlan() ── normalises task defaults ──▶ ProjectPlan ──▶ plan.json (state dir)
    │
    ▼
 analyzePlan()  ─ union-find grouping, conflict detection, cycle/missing-dep check
    │
    ├──▶ Workstream[]  (count derived from the plan — never fixed)
    ├──▶ conflicts[]   (resource → owner workstream)
    ├──▶ cycles[] / missingDependencies[]   (plan refuses to save on these)
    │
    ▼
 SwarmManager.planSwarms()  ── one SwarmRuntime per workstream (status: planned)
    │
    ▼
 opencode-swarm run   ── monitor loop, every pollIntervalMs (default 2 s)
    │
    │  1. recompute readiness (Scheduler)
    │  2. launch eligible workstreams ── startSwarm():
    │        router.route()            → RoutingDecision (free-first,
    │                                    excluding saturated providers)
    │        ensureWorktree()          → git worktree  swarm-<workstreamId>
    │        renderBrief()             → swarms/<id>/brief.md
    │        POST /api/session         → session led by `swarm-lead`
    │        bus.register()            → session joins the ISCP registry
    │        POST /api/session/<id>/prompt  (brief + lead instructions)
    │  3. permissionGate.poll()        → answer requests for managed sessions
    │     bus.flush()                  → deliver queued inter-session messages
    │     monitor running swarms ── collectReports() / detectInterruption()
    │                                → resumeSession() | detectFailure() → handleFailure()
    │                                → idle-timeout check (sessionIdleTimeoutMs)
    │  4. collect handoffs ── swarms/<id>/handoff.json  → status: review
    │  5. integrate ── IntegrationManager.validate() → integrate()
    │        validate: ownership · overlap · dependency files · contracts · verification cmds
    │        integrate: git merge --no-ff into swarm/integration/<plan.id>
    │  6. free-model recovery (router.recover(), every modelRecoveryCheckIntervalMs)
    │  7. completion check → save state → sleep(pollIntervalMs)
    │
    ▼
 state.json (RuntimeState, epoch += 1 on exit)
    │
    ▼
 swarms/<id>/handoff.json ─▶ IntegrationRecord[] ─▶ renderProjectReport()
                                                       │
                                                       ▼
                             <stateDir>/project-execution-report.md

 side channels (no manager relay required):
   ISCP   <stateDir>/iscp/{registry.json,messages.jsonl}  session ↔ session
   audit  <stateDir>/decisions.jsonl, model-decisions.jsonl
```

Each stage persists before the next one runs: `savePlan`, `saveState`,
`writeSwarmBrief`, `writeSwarmReport`, `writeSwarmHandoff`, `logDecision`,
`logRoutingDecision`. A restart re-enters the loop at step 1 with the state
loaded from `state.json`.

## Persistent state layout

`SwarmStore(projectRoot, stateDirName, projectId)` builds
`stateDir = <projectRoot>/<stateDirName>/<projectId>`. Defaults:
`stateDirName = ".opencode-swarm"` (`SwarmConfig.stateDir`, leading `./`
stripped), `projectId` = the OpenCode project whose `canonical` path equals
`--dir`/cwd. OpenCode registers a project only once a session exists in it,
so `plan` and `run` register an unregistered root by creating one empty
session (`title: opencode-swarm project registration`, no prompt → no model
cost) and print `Registered OpenCode project <id> for <path>`; when
registration fails they print `warning: could not register project at
<path>: …` and continue with an empty id, so state lands in `default/`.
`status`, `report`, `recover` and `iscp` only look the id up and never
register.

```
<projectRoot>/.opencode-swarm/<projectId>/
├── plan.json                    savePlan/loadPlan — the normalised ProjectPlan
├── state.json                   saveState/loadState — RuntimeState (atomic write)
├── decisions.jsonl              logDecision — append-only control-plane audit
├── model-decisions.jsonl        logRoutingDecision — every RoutingDecision
├── models.json                  ModelRouter per-model failure/cooldown state
├── project-execution-report.md  written by `run` (and by `report --out`)
├── iscp/
│   ├── registry.json            InterSessionBus.register — project-scoped sessions (atomic write)
│   └── messages.jsonl           InterSessionBus — every message + delivery transition (append-only)
└── swarms/<swarmId>/
    ├── brief.md                 writeSwarmBrief — rendered execution brief
    ├── progress.jsonl           writeSwarmReport — one SwarmReport JSON per line
    ├── handoff.json             writeSwarmHandoff — HandoffReport (machine form)
    └── handoff.md               writeSwarmHandoff — rendered markdown twin
```

Notes matching `store.ts` exactly:

- All JSON documents are written atomically (`.tmp-<pid>-<ts>` then `rename`);
  JSONL files are append-only.
- `swarmDir(swarmId)` = `<stateDir>/swarms/<swarmId>`; message file names are
  sanitised (`[^a-zA-Z0-9._-]` → `_`).
- `init()` also appends `<stateDirName>/` to `.git/info/exclude` so
  coordination state (absolute paths, session ids, command audit trail) stays
  out of version control even without a `.gitignore`. That exclusion is
  local-only: a custom `stateDir` must also be added to the project's own
  `.gitignore`, and `doctor` warns when it is not.
- `listSwarmsOnDisk()` enumerates `swarms/` (dot-entries filtered);
  `reset()` removes and recreates `stateDir` (library API — the CLI exposes no
  reset command).
- `doctor` and `models` resolve the same project id as `plan`/`run`/`recover`
  (without registering one), so router state is
  `<stateDir>/<projectId>/models.json`, falling back to
  `<stateDir>/default/` only for an unregistered root.

`RuntimeState` (the contents of `state.json`, `schemaVersion: 1`):

| Field | Meaning |
|---|---|
| `plan` | The `ProjectPlan` as executed. |
| `workstreams` | Derived workstreams (recomputed from the plan on every `run`). |
| `swarms` | `SwarmRuntime[]` — one per workstream, with session/worktree/brief pointers, `free`, `lastActivityAt`, reports, blockers, handoff, `verified`, `resumes`. |
| `tasks` | `Record<taskId, Task>` — the live task state machine (null-prototype object; reserved ids `__proto__`/`constructor`/`prototype` are rejected at plan time). |
| `claims` | Active exclusive task claims, keyed by task id. |
| `integration` | `IntegrationRecord[]` — validation + merge outcome per swarm. |
| `blockers` | Project-level blockers. |
| `routingDecisions` | Routing decisions captured in state. |
| `startedAt` / `updatedAt` | Timestamps. |
| `epoch` | Monotonic run counter; incremented when `run` exits, so recovery never re-runs completed work. |

## Coordination protocol

Sessions cannot talk to each other directly *through the manager*. All
coordination runs over the persistent state directory or the ISCP bus; nothing
is conversation-only.

### 1. Execution brief (manager → swarm)

Rendered by `coordinator.renderBrief`, written to `swarms/<id>/brief.md`, and
delivered as the session's first prompt (the prompt also states the lead's own
session id and the coordination state directory, because reading them from the
environment is denied by policy — plus lead instructions: form a team
from the task list, delegate, run independent tasks concurrently, publish
structured reports, report quota/rate-limit failures instead of silently
switching models).

Sections and their fields:

| Section | Contents |
|---|---|
| Header | Swarm ID, Workstream ID, Project (`name`, `id`), Phase (organisational only — not a barrier), Your role, Working directory (worktree or plan root). |
| Mission | Deliver the workstream completely; delegate. |
| Your team | Form the team dynamically from the task list; one agent per coherent area; never more agents than tasks. |
| Agreed contracts | `plan.contracts` — `name` + `definition`, "implement against these, do not renegotiate silently". |
| Tasks | Table: ID · Description · Depends on · Owner · Acceptance criteria · Verification. |
| File and resource ownership | Exclusive paths owned by this swarm, then foreign paths owned by other swarms (do not modify). |
| Reporting protocol | Exact path `stateDir/swarms/<swarmId>/progress.jsonl`, the example `SwarmReport` JSON, and the instruction to write `handoff.json` with the extra fields `summary`, `contracts`, `evidence`, `deviations`, `nextAction`. |
| Rules | Six bullets: no overwriting others' work, no writes outside ownership, no claiming running tasks, no completion without executed evidence, prefer the assigned free model and report failures, escalate blockers promptly. |
| Completion criteria | Workstream acceptance criteria + verification commands. |

File constants: `BRIEF_FILE = "brief.md"`, `REPORT_FILE = "progress.jsonl"`,
`HANDOFF_FILE = "handoff.json"`.

### 2. Progress report (swarm → manager)

`SwarmReport` — one JSON object per line. Two collection channels
(`SwarmManager.collectReports`):

1. **File channel** — lines appended to `swarms/<id>/progress.jsonl` (the
   channel the brief mandates).
2. **Fenced-inline channel** — used only when the file holds no reports: the
   session's last assistant message is parsed for a ```swarm-report (or
   generic ```json) block via `parseReport`, coerced through
   `normalizeReport`, persisted to `progress.jsonl`, and applied only if its
   `swarmId` matches the swarm.

New lines are appended to `swarm.reports`, and the **latest** report's
`status` and `blockers` are applied to the swarm record, with
`lastActivityAt` refreshed and a `swarm.report` decision logged.

| Field | Type | Notes |
|---|---|---|
| `swarmId` | string | Required; inline reports with a foreign id are ignored. |
| `sessionId` | string? | Session that published it. |
| `status` | `WorkstreamStatus` | Applied to the swarm. |
| `completedTasks` / `activeTasks` / `upcomingTasks` | string[] | Task ids. |
| `filesModified` | string[] | |
| `interfacesChanged` | string[] | Checked against `plan.contracts` at integration. |
| `testsExecuted` | string[] | |
| `testResults` | `{ command, result: "pass"\|"fail"\|"skip", detail? }[]` | Evidence, not assertions. |
| `blockers` | `Blocker[]` | `id`, `title`, `detail`, `owner?`, `needsDecision`, `raisedAt`, … |
| `decisionsNeeded` | string[] | |
| `remainingEstimate` | string | Free-form ("2h"). |
| `at` | number | Epoch ms. |

`normalizeReport` coerces every field (invalid `status` falls back to
`running`, non-string array entries dropped, `testResults` results restricted
to `pass`/`fail`/`skip`) so agent-produced JSON can never crash the control
plane.

### 3. Handoff (swarm → manager)

`HandoffReport` — written by the swarm lead to `handoff.json` when the
workstream is complete (a rendered `handoff.md` twin is produced by the same
store call). `collectHandoff` reads the file first (normalised through
`normalizeHandoff` on read); only if it is absent does it fall back to
parsing a fenced JSON block (```` ```json ```` or ```` ```swarm-handoff ````)
out of the session's last assistant message, normalise it, and persist it. On
collection the manager sets the swarm **and** its workstream to `review` and
re-writes the handoff to disk.

| Field | Type |
|---|---|
| `swarmId`, `workstreamId` | string |
| `sessionId` | string? |
| `status` | `WorkstreamStatus` |
| `summary` | string |
| `completedTasks` | string[] |
| `filesModified` | string[] |
| `interfacesChanged` | string[] |
| `contracts` | `{ name, definition }[]` |
| `testsExecuted` | string[] |
| `testResults` | `{ command, result, detail? }[]` |
| `evidence` | `Evidence[]` — `{ kind: "command"\|"test"\|"screenshot"\|"review"\|"file"\|"note", source, detail, at }` |
| `blockers` | `Blocker[]` |
| `deviations` | string[] |
| `nextAction` | string |
| `completedAt` | number (epoch ms) |

### 4. Direct session messaging (ISCP)

`src/iscp.ts` (`InterSessionBus`) lets registered sessions message each
other without any manager relay. State lives under `<stateDir>/iscp/`:
`registry.json` (registered sessions, atomic write) and `messages.jsonl`
(every message plus each delivery transition, append-only). Properties as
implemented and covered by the ISCP test suite:

- **Project-scoped and authenticated.** Registration and delivery are refused
  across projects (`cross_project`); senders and recipients must be registered
  (`unauthorized_sender` / `unauthorized_recipient`); self-send is refused.
  First registration issues an unguessable send token and registration secret
  (`randomBytes(32)`, file mode `0600`). Re-registration requires the secret
  and rotates both; existing credentials are never reprinted. Every
  `send()`/`iscp send` verifies the sender token and every
  `acknowledge()`/`iscp ack` verifies the recipient token. Structural
  identifiers are constrained to `^[A-Za-z0-9_.:-]{1,64}$`.
- **Delivery lifecycle:** `queued → delivered → acknowledged → responded`,
  plus terminal `failed` and `expired`. Submitting to the queue is never
  reported as receipt.
- **Idempotent.** A deterministic key (sha256 over from/to/type/conversation/
  subject/body/correlation, first 32 hex chars) suppresses duplicate sends —
  a resend returns the original message.
- **Asynchronous, bounded retry.** Delivery is
  `prompt(destination, rendered, { delivery: "queue" })`. Defaults:
  `maxAttempts = 5`, `retryBackoffMs = 2000` (doubled per attempt),
  `messageTtlMs = 24 h`, `stallThresholdMs = 15 min`. Only
  `network_error` / `rate_limited` / `provider_outage` are retried.
- **Correlation settles parents only from recipients.** A correlated reply
  from one of the parent message's `destinationSessionIds` marks the parent
  `responded`; a correlated message from a third party is delivered as data but
  never settles the parent. `ACKNOWLEDGEMENT` is never accepted by `send()` —
  an ack is an identity claim and must go through authenticated
  `acknowledge()`/`iscp ack`, which verifies the recipient token.
- **Untrusted and redacted.** `redactMessageContent` strips secret-looking
  values, including 32-hex registration tokens and long `cnv_` bearer-style
  conversation ids, from subject/body and every string in the structured
  `data` payload at rest; rendered messages are explicitly labelled data that
  never overrides the recipient's brief or security rules.
- **Health.** Unanswered `REQUEST` / `ASSISTANCE_REQUEST` /
  `CONTRACT_PROPOSAL` messages older than 15 min are stalls; a conversation
  with ≥ 3 open requests is a deadlock.
- **Wired in.** `run` creates the bus, registers every launched/resumed
  session (`iscp.register.failed` is logged, launch continues), and flushes
  queued messages every tick. The CLI exposes `opencode-swarm iscp
  register|discover|send|inbox|pending|conversations|ack|flush|health`
  (see [operations](swarm-operations.md)).

### 5. Legacy message relay (no callers)

The earlier per-actor inbox (`store.sendMessage` / `store.readMessages`) and
the `CoordinationMessage` type with its renderer were removed once ISCP
landed: one protocol, not two. `events.jsonl` and `logEvent` were removed with
them. ISCP is the only session-to-session channel.

Fence markers for text-embedded payloads: `REPORT_FENCE = "swarm-report"`,
`HANDOFF_FENCE = "swarm-handoff"` (a generic ```` ```json ```` block is
accepted as a fallback by `extractFence`).

## Unattended permission gate

Unattended swarm sessions must never stall on a permission prompt — and must
never be answered for casually. `run` constructs a `PermissionGate`
(`permission.ts`, re-exported by `swarm.ts`) with `DEFAULT_PERMISSION_POLICY`, polling every tick over the
plan root and every swarm worktree, for exactly the session ids this run
owns.

| Step | Behaviour |
|---|---|
| Scope | Pending permission requests are listed per directory (plan root first, then worktrees). Requests this process already decided are skipped. |
| Fail closed | A request from a session **not** in the managed set is never answered: a `permission.skipped` decision is logged with the reason. |
| Deny baseline | Any resource matching `policy.deny` → reject: `rm -rf`, `git reset --hard`, `git push`, `git clean -f`, `sudo`, `curl/wget | sh`, `dd if=`, `mkfs`, `chmod -R 777`, fork bombs, `shutdown/reboot/halt/poweroff`, `npm/pnpm/yarn publish`, `npm/pnpm/yarn/npx exec\|dlx\|run-script`, `opencode-swarm iscp register\|ack`, archive creation/extraction commands (`tar`, `gtar`, `bsdtar`, `unzip`, `zip`, compressors and other archive aliases), and secret-bearing environment files — the pattern `/\.env(?!\.example\b)/i` denies `.env`, `.env2`, `.envrc`, `.env.local`, `.env.production` (and the read/redirect variants) while `.env.example` stays writable — plus `GIT_DENY`: `git stash drop\|clear`, `git remote add\|set-url\|rm\|remove\|prune\|update`, `git branch -D`, `git tag -d`, and network operations `git fetch\|pull\|clone\|submodule update` (including via `git -C <path>`). |
| Risky constructs | `RED_FLAGS` are checked independently of the allow list: `sudo`, `rm -rf`, `git push`, piped shells, `dd if=`, `mkfs`, `chmod -R`, package publish/publish-like flags, lowercase `git -c`/`--config-env` including `--config-env=value` (uppercase `git -C <dir>` remains legal), command/process substitution (`$()`, backticks, `<(`, `>(`), newlines and shell separators (`;`, `&`, `\|`), every `~` token (`~user` as well as `~/`), `${env}` references, and `system(`. Tokenised argv guards then reject inline-code flags (`-c/-e/-r/--eval/…`) and nested executors (`node ./probe.js`, `npm exec -- node -e …`, `pnpm dlx pkg@latest`, `python3 ./probe.py`) in **any** position, plus `find -exec/-delete/-fprint` and GNU `sed` `e`/`s///e`. Archive tools are denied as a whole family (see below), so tar option abbreviations are never parsed for approval. |
| Containment | Before any approval, every action is checked against **all directories the run manages** (the plan root **and** each swarm worktree) via `pathContainedInAny`: home-relative paths and `..` traversal rejected; path-like tokens, `--flag=value` values, `@file` arguments and redirection targets must resolve inside at least one root (realpath-based, symlink-safe, sibling-prefix-safe; `/` itself rejected). Coordination state under every managed coordination root (derived from the configured `stateDir`, including each worktree's copy) is denied for shell access except for progress/handoff publication through `edit`; `iscp/registry`, `iscp/messages.jsonl`, `state.json`, `decisions.jsonl`, `model-decisions.jsonl` and `brief.md` are denied by path fragment regardless of the directory name. Attached path-valued short options (`grep -f<path>`, `cp -t<path>`, `sort -o<path>`, `git -C<path>`, …) are rejected; use a separate operand so containment can inspect it. Archive member names and tar transforms never appear in argv, so containment does not try to reason about them: every archive command is denied instead. `stateDir`, `--config`, `--plan` and `report --out` are validated at their point of use. A session may reference its worktree *and* the project root. |
| Shell | **Allow-list only, never compound.** `isApprovedShellCommand()` checks the tokenised argv, not just a prefix regex; a listed single command → `once`, while a chained command, newline, unlisted command, input redirection or redirection to an outside path → reject with *"command is not on the approved allow list; request a policy extension instead"* (or the specific risky-construct/containment reason). Approved families are narrow: `pnpm\|npm\|yarn install/ci/test/lint/typecheck/build/check/format/verify` and `run <test\|typecheck\|lint\|build\|check\|format\|verify>`; `node --test`, `tsc --noEmit`, `python3 -m pytest/unittest`, `pytest`, `go test/vet`, `cargo test/check/clippy/fmt`, `make test/check/lint/verify`, `eslint`, `prettier --check`, `biome/ruff check`, `dotnet test/build`, `swift/dart/flutter/composer test`; local git inspection and mutation (`status/diff/log/show/branch/rev-parse/ls-files/blame/stash/remote/describe/shortlog/ls-tree/cat-file/add/commit/checkout/switch/merge/cherry-pick/revert/tag`) plus `git -C <path> …` (path containment-checked); inspection/in-tree file operations (`ls`, `cat`, `rg`, `sed`, `mkdir`, `cp`, …); safe builtins and `jq`; and the control plane CLI (`opencode-swarm iscp <safe subcommand>\|status\|report\|models\|doctor\|recover`). `exec`, `dlx`, arbitrary `run`, `dev`, `start`, `publish`, `git fetch/pull/clone`, `iscp register/ack` and every archive creation/extraction command (`tar`, `unzip`, aliases and long-option forms) are never auto-approved — including a read-only `tar -tf` listing. |
| Other actions | Approved when within the managed working directories (`once`). |
| Audit | Every outcome is appended to `decisions.jsonl`: `permission.decided` with action, resources passed through `redactSecrets()`, decision and reason. |

The allow list deliberately keeps `node --test <contained-file>`, `pnpm test`
and `pnpm install` auto-approved as **verification/dependency execution by
design**. They still pass the containment and risk checks above; they are not a
general licence to run arbitrary scripts or network-fetching commands.

Archive extraction is **not** such an exception. Managed sessions cannot create
or extract archives: `tar` (all aliases and abbreviations, including
`--xform`, `--transform`, `--absolute-names`, `--directory`, `--exclude` and
`--wildcards`), `unzip` and the wider compressor/archiver family are denied at
both the policy baseline and the argv boundary. An operator-approved policy
extension is required if a workflow genuinely needs archive handling; no
read-only listing exception is granted because archive member names are not
visible to the containment pass.

The gate never widens the global deny baseline (pinned by the test *"the
gate never widens the global deny baseline"*), and `evaluatePermission` is
covered by `permissions.test.ts` (allow-list default-deny, inline interpreter
rejection, compound-command rejection, `.env`-adjacent protection with
`.env.example` exempted, path-containment bypasses including `~user`,
redirection and `@file` targets, symlink resolution, sibling-prefix rejection,
containment across every managed directory, shell-out attempts from
allow-listed families, destructive git subcommands, attached short-option
paths, default/custom `stateDir` coordination state, archive transform/
extraction escapes (default and custom `stateDir`), audit redaction).

## Ownership and conflict rules

1. **Resource scopes.** Every task and workstream carries a `ResourceScope`:
   `paths` (exact, exclusive), `globs` (pattern ownership), `shared`
   (free-form resources such as databases, ports, CI jobs).
2. **Grouping at plan time.** `analyzePlan` unions tasks that declare the same
   non-`default` workstream, and tasks that claim the same resource *when they
   do not belong to differently declared workstreams*. Tasks that share a
   resource across two declared workstreams are deliberately **not** merged —
   that would hide a real coordination problem.
3. **Conflicts.** A resource claimed by more than one derived workstream
   produces a conflict record: `{ resource, kind, taskIds, workstreamIds,
   ownerWorkstreamId, resolution }`. The owner is the workstream holding the
   highest-priority claim (ties broken by task id); the resolution text
   assigns exclusive ownership and requires the other workstreams to agree an
   interface contract before touching the resource. `plan` prints conflicts as
   a warning (it does not fail on them; cycles and missing dependencies do
   fail).
4. **Brief-time boundaries.** The brief lists the swarm's exclusive paths and
   the paths owned by other swarms, and states that touching another swarm's
   files is a hard violation to be reported, not overwritten.
5. **Worktree isolation.** When `useWorktrees` is on and the OpenCode project
   id resolved, `startSwarm` creates (or reuses) a worktree named
   `swarm-<workstreamId>` through the worktree API and runs the session with
   `location.directory` set to it; the branch is read with
   `git branch --show-current`. The workstream id is sanitised
   (`[^A-Za-z0-9._-]` → `-`) before it becomes a path/branch component.
   Worktree creation failure is logged (`swarm.worktree.failed`) and the
   swarm falls back to the plan root.
6. **Validation at integration.** `IntegrationManager.validate` records, in
   order: files touched but outside the declared ownership (when ownership is
   declared) and not listed in the handoff; files also touched by any other
   swarm with a handoff in `review`/`completed`, or merged earlier in the same
   `integrateAll()` pass (overlap); dependency-file changes (informational, from
   a fixed list: `package.json`, `pnpm-lock.yaml`, `package-lock.json`,
   `yarn.lock`, `requirements.txt`, `pyproject.toml`, `go.mod`, `Cargo.toml`,
   `pom.xml`, `build.gradle`, `composer.json`); `interfacesChanged` entries
   with no matching `plan.contracts` entry; and every workstream verification
   command. Each command is re-checked against the permission policy at the
   execution boundary and then spawned with `execFile` and an explicit argv —
   no `bash -c`, no shell expansion — in the swarm's worktree (15-minute
   timeout). Any overlap, interface/ownership finding, rejected command, or
   non-zero exit makes the record `failed`; otherwise `validated`.
7. **Merge.** Only `validated` records merge (`rejected` otherwise). The
   integration branch is `swarm/integration/<plan.id>`; the merge is
   `git merge --no-ff --no-edit <swarm branch>`. Conflicts are never resolved
   automatically: the merge is aborted, conflict lines are recorded, and the
   swarm is set to `failed` with an `Integration failed` blocker
   (`needsDecision: true`). A swarm with no branch (it worked in the primary
   worktree) is marked `merged` without a git operation. Branch names derived
   from the plan are validated with `isSafeRef` before any git invocation.
   `integrateAll()` is idempotent: a swarm with a `merged` record in
   `state.integration` is never validated or merged again, even if its status
   was not yet advanced to `completed`; a swarm already `completed` remains
   only in the overlap comparison set.
8. **Exclusive task claims.** `Scheduler.claim` refuses a second claim on the
   same task id, so duplicate execution is impossible by construction; claims
   are released on completion, failure, block, cancel, or review submission.
   Per its own contract, this is an internal API: the run loop enforces
   uniqueness structurally (one swarm per workstream, planner-assigned
   exclusive file ownership, brief rules forbidding cross-claims), and leads
   report task state rather than claiming through it — see
   [Known limits](#known-limits--not-yet-verified-live).

## Concurrency model

- **Single process, single loop.** `run` executes one monitor loop in the
  calling process: recompute → launch → permission gate + ISCP flush →
  monitor → collect handoffs → integrate → recover models → completion check
  → save → sleep (`pollIntervalMs`, default 2000 ms). **Collecting a handoff
  stages task state** (`stageHandoffForIntegration` in `cli.ts`, backed by
  `applyHandoff`): tasks the handoff reports done move to `review` with its
  evidence and become `completed` only after `integrateAll()` merges the
  branch. Tasks the handoff does not report are failed (or blocked when the
  handoff itself says the workstream stalled), and a failed integration returns
  staged tasks to `ready`/`planned` with an explicit blocker. The loop
  stops when every task is `completed`/`cancelled`/`failed` and no swarm is
  `running`/`review` — printing `Execution finished.` — or at the safety
  deadline (`--max-minutes`, default 240).
- **Session gates.** Before starting a swarm, `Scheduler.canStartSession`
  counts swarms in `running` or `review`: global cap
  `maxConcurrentSessions` (4), per-project cap `maxConcurrentSessionsPerProject`
  (3). Launching stops for this tick when either cap is reached. Both caps are
  enforced by the CLI.
- **Provider cap at routing time.** `startSwarm` passes
  `excludeProviders: saturatedProviders(state, maxConcurrentRequestsPerProvider)`
  into `route()`: a provider already running `maxConcurrentRequestsPerProvider`
  (default 3) swarms is excluded from model selection for the next launch.
- **Paid cap.** `canStartSession` also checks `maxConcurrentPaidRequests` when
  given a `model`. Because the CLI cannot know the model before routing,
  `startSwarm` enforces it directly: after routing, if the chosen model is
  paid and `maxConcurrentPaidRequests` paid swarms are already running, the
  launch is deferred (the swarm stays `planned`, logged as
  `swarm.deferred.paid-limit`, and retried on a later tick).
- **Task ordering.** `readyTasks()` sorts by critical-path length
  (distance to sink, descending), then `priority` (descending), then task id.
  A task is `ready` only when every `dependsOn` task is `completed`; a failed
  dependency never unblocks its dependents.
- **Phases are not barriers.** `Phase` and `Workstream.phase` are
  organisational groupings; a task runs the moment its own prerequisites are
  met, regardless of unrelated tasks in the same phase.
- **Workstream readiness.** A workstream may launch when all of its tasks are
  `ready` or `completed` and its swarm is still `planned`.
- **Idle timeout.** Each tick, `monitor` compares `swarm.lastActivityAt`
  (refreshed on launch, on new reports) against `sessionIdleTimeoutMs`
  (default 30 min). A swarm past the limit is set to `blocked` with a
  `needsDecision` blocker, its session is interrupted (freed, not killed), and
  `swarm.idle.timeout` is logged.
- **Failure handling inside the loop.** Each tick, `monitor` first collects
  reports, then checks for an interrupted session (`detectInterruption` →
  `resumeSession`, capped by `maxRetries`), then inspects the session's
  messages; an `idle` message whose `outcome` is not `succeeded`, or an
  assistant message carrying an error, triggers `handleFailure` (classify →
  record cooldown → defer or switch model, capped by `maxRetries`).

## Known limits / not yet verified live

- **Baseline live verification covered the CLI surface only.** `doctor`,
  `plan`, `run --dry-run`, `status`, `report`, `recover`, `iscp health` and
  documented error exit codes were exercised against a live OpenCode server
  v2.3.0 before the security/auth changes; those changes are covered by the
  test suite only. Session creation, prompting, model switching, worktree
  creation, permission request/reply and ISCP delivery are exercised through
  `test/mock.ts` (`MockOpenCodeClient`), not against a real server.
- **Task advancement is driven by handoffs, not by per-task claims.**
  `Scheduler.claim()` has no caller in the run loop: uniqueness is enforced
  structurally (one swarm per workstream, exclusive file ownership assigned by
  the planner). A successful handoff stages its tasks in `review`; they are
  completed only when `integrateAll()` merges the branch. A swarm that finishes
  without reporting a task *fails* that task, and a `blocked`/`failed` handoff
  or an unresolved `needsDecision` blocker *blocks* its tasks — none of these
  paths can produce a green run.
- **Failed or blocked swarms are never relaunched automatically.** Launch
  requires `swarm.status === "planned"`; integration failure, blocked handoffs
  and idle timeout set `failed`/`blocked` with `needsDecision` blockers, which
  only a human (or a re-plan) clears. A failed integration returns staged tasks
  from `review` to `ready`/`planned` with an explicit blocker. `recover`
  reports `running` swarms only. Workstreams are marked `completed` only when
  every task is `completed`/`cancelled` and no sibling swarm remains open.
- **One channel, not two.** The legacy `messages/<recipient>.jsonl` relay,
  `CoordinationMessage`, `coordinator.renderMessage`, `parseHandoff` and
  `logEvent`/`events.jsonl` were all removed once ISCP was proven; there is
  no parallel, half-wired path left to keep straight.
- **`doctor`/`models` router state path** — resolved: both resolve the same
  project id as `plan`/`run`/`recover` (without registering one), falling back
  to `default` only for an unregistered root, so cooldowns recorded by `run`
  are visible in `doctor` for every project.
- **Inert configuration keys.** `modelCooldownMs` (120 000) and
  `worktreeRoot` are declared in `SwarmConfig` but read by no code path; in
  `router.ts`, `minPaidSuitability` is set but never read. `maxConcurrentPaidRequests`
  and `maxConcurrentRequestsPerProvider` are both enforced (see the
  concurrency model).
- **ISCP delivery is not verified against live sessions.** The bus is covered
  by its test suite against the mock; the run-loop flush and real
  `prompt(..., { delivery: "queue" })` behaviour have not been exercised
  against a real server in this run. `InterSessionBus.persist()` is a no-op
  (every transition is appended separately).
- **Legacy ISCP registry records fail closed on re-registration.** Records
  written before `registrationSecret` existed cannot prove ownership to the
  CLI, so `iscp register` refuses them until the control plane re-registers the
  session internally (next launch/resume rotates both credentials) or an
  operator removes the stale record. There is no secret backfill.
- **`SYSTEM_PREFIXES` is dead code** in `swarm.ts` — declared, never
  referenced.
- **No branch push, no automatic conflict resolution, no cross-project
  scheduling** — integration stops at a local merge into
  `swarm/integration/<plan.id>`.
