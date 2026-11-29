# Swarm operations — runbook

Scope: operating the `swarm/` control plane (`@opencode-swarm/control-plane`,
CLI `opencode-swarm`) — prerequisites, install, command reference with exit
codes, plan and configuration formats, state layout, recovery procedures and
verification. Architecture and routing policy are documented separately:
[swarm-architecture.md](swarm-architecture.md),
[model-routing.md](model-routing.md).

Last verified: 2026-11-29 on Node v26.13.0, pnpm v12.19.0, git 2.56.1.
Baseline CLI outputs were captured against an OpenCode server v2.3.0; the
security/auth and run-loop changes in this revision are covered by the test
suite rather than a fresh live run. Current suite: **132 tests, 132 pass,
0 fail** (`pnpm run typecheck` clean).

## Prerequisites

| Requirement | Verified | Notes |
|---|---|---|
| Node.js ≥ 22.6.0 | v26.13.0 | Declared in `swarm/package.json` `engines`. The CLI runs as plain ESM TypeScript via `node ./src/cli.ts` (the bin shebang adds `--experimental-strip-types`). |
| pnpm | v12.19.0 | The project's package manager. |
| git | 2.56.1 | Required for worktrees and integration merges. |
| A running OpenCode server | v2.3.0 | The CLI connects on every command. URL discovery: `OPENCODE_SERVER_URL` / `OPENCODE_BASE_URL`, else the local service. Authentication uses the service password read from `~/.config/opencode/service.json` (fallback `~/.local/share/opencode/service.json`) — the control plane reads this mechanism at runtime; no credentials are stored in this repository. |
| `swarm-lead` agent | installed | `doctor` fails (exit 1) without it. This repo ships it at `global/agents/swarm-lead.md`; install into `~/.config/opencode/agents/`. |

## Install and health check

```bash
cd swarm
pnpm install        # lockfile present — expect "Already up to date"
pnpm run doctor     # or: node ./src/cli.ts doctor
```

Expected `doctor` output (counts are environment-specific):

```
OpenCode server: 2.3.0 (pid 9167)
URL: http://127.0.0.1:49374
Agents discovered: 28
Swarm lead agent: swarm-lead (primary)
Models in catalogue: 77 (15 free)
Usage opencode-go/rolling: 10% used
Usage opencode-go/weekly: 83% used
Usage opencode-go/monthly: 41% used
```

Exit codes: `0` healthy; `1` when the `swarmLeadAgent` is not registered
(the output names the missing agent) or the server is unreachable. When a
custom `stateDir` is configured and not listed in the project's `.gitignore`,
`doctor` also prints a warning (still exit `0`) telling the operator to add
`<stateDir>/`: the store's `.git/info/exclude` entry is local-only and is not
shared with collaborators.

`doctor` and `models` resolve the same project id as `plan`/`run`/`recover`
(without registering one), so their router state is `<stateDir>/<projectId>/models.json`.

## CLI reference

Run as `node ./src/cli.ts <command> [args]` from `swarm/`, or through the
installed bin `opencode-swarm`. `--config`, `--plan` and `report --out` are
resolved against the project root and must stay inside it (symlinks resolved);
`stateDir` is validated the same way when the store is constructed. Global
flags apply to every command:

| Flag | Default | Meaning |
|---|---|---|
| `--dir <path>` | cwd | Project root; resolves the OpenCode project id (`plan`/`run` [register it](#project-registration) if absent). |
| `--config <file>` | — | JSON overlay merged over `DEFAULT_CONFIG`. **A missing file is silently ignored** (falls back to defaults). |
| `--plan <file>` | — | `run` only: plan file, used **only when no saved state exists**. If state exists, the flag is ignored. |
| `--dry-run` | off | `run` only: print readiness, the concurrency gate and a per-workstream verdict; start nothing. |
| `--max-minutes <n>` | 240 | `run` only: safety budget, accepted only as a positive integer string. The loop normally exits on completion (`Execution finished.`); if it expires with work outstanding the run prints `Incomplete: …` and exits **1**. Invalid values are usage errors (exit **2**). |
| `--debug` / `DEBUG=1` | off | Print stack traces on uncaught errors (exit 1). |

### Commands and exit codes

| Command | Purpose | Exit codes (verified live 2026-11-15) |
|---|---|---|
| `doctor` | Server, agent, model and quota health check. | `0` healthy · `1` swarm-lead missing or server unreachable |
| `plan <file>` | Analyse the plan, derive workstreams, persist `plan.json` + `state.json`. | `0` written · `2` no file argument, malformed JSON/shape, unsafe verification or plan root outside the project · `1` unreadable file (ENOENT), dependency cycles or missing dependencies |
| `run` | Execute the plan with concurrent swarm sessions. | `0` all tasks terminal-success/cancelled and no active swarms · `2` no state and no plan file, malformed plan/persisted plan, invalid `--max-minutes`, cycles or missing dependencies · `1` failed/blocked/outstanding work or uncaught error |
| `status` | Print project, task counts and swarm records. | `0` · `1` no state / server unreachable |
| `report [--out <file>]` | Write the markdown execution report (default `<stateDir>/project-execution-report.md`). | `0` · `1` no state |
| `models` | Routing table for the fixed class `implementation`. | `0` |
| `recover` | Re-check cooled-down models; list active swarms. | `0` · `1` no state |
| `iscp <sub>` | Inter-session messaging (below). | per subcommand |

`plan` prints derived workstreams, fails on cycles and missing dependencies,
and **warns** on resource conflicts without failing. `run` re-applies the
same cycle/missing-dependency validation (exit `2`) before executing.

### Project registration

OpenCode registers a project only once a session exists in it; without a
project id, worktree isolation would be silently disabled (`cli.ts`,
`resolveOpenCodeProjectId`). Therefore:

- `plan` and `run` resolve the project id for `--dir`/cwd and **register it
  when missing** by creating one empty session (`title`
  `opencode-swarm project registration`, `location.directory` = root, no
  prompt → no model cost), then re-read the project registry. Success prints
  `Registered OpenCode project <id> for <path>`; failure prints
  `warning: could not register project at <path>: …` and the command
  continues with an empty id — state lands under `<stateDir>/default/`.
- `status`, `report`, `recover` and `iscp` only look the id up and never
  register; for an unregistered root they operate on `<stateDir>/default/`.

### ISCP subcommands

`opencode-swarm iscp <sub>` — the durable session-to-session bus (see
[architecture §4](swarm-architecture.md)):

| Subcommand | Flags | Exit codes |
|---|---|---|
| `register` | `--session <id>` (required), `--swarm`, `--agent`, `--workstream`; re-registration also requires `--registration-secret <secret>`; prints newly issued credentials | `0` · `2` missing `--session`, malformed id or missing `--registration-secret` on re-registration · `1` cross-project refusal, invalid secret |
| `discover` | `--swarm`, `--agent` (filters) | `0` (prints `no registered sessions` when empty) |
| `send` | `--from <id>`, `--token <send-token>`, `--to <id[,id]>`, `--subject <s>` (required); `--type <TYPE>` (default `INFORMATION`), `--body`, `--conversation`, `--correlation`, `--priority <0-9>`, `--task`, `--swarm` | `0` queued/delivered · `1` delivery `failed`, bad token or unregistered peer · `2` missing required flag, malformed identifier, unknown `--type` |
| `inbox` | `--session <id>` (required) | `0` (incl. empty inbox) · `2` missing `--session` |
| `pending` | `--session <id>` (required) | `0` · `2` missing `--session` |
| `conversations` | — | `0` |
| `ack` | `--message <id>`, `--by <session>`, `--token <recipient-token>` (all required) | `0` · `1` unknown message / non-recipient / bad token · `2` missing flag or malformed identifier |
| `flush` | — | `0` · `1` any message failed to deliver |
| `health` | — (default subcommand) | `0` no stalls · `1` stalled requests exist · `2` unknown subcommand |

Message types: `INFORMATION`, `REQUEST`, `RESPONSE`, `ANNOUNCEMENT`,
`CONTRACT_PROPOSAL`, `CONTRACT_APPROVAL`, `CONTRACT_CHANGE`, `BLOCKER`,
`ASSISTANCE_REQUEST`, `HANDOFF`, `ACKNOWLEDGEMENT`, `ESCALATION`,
`TASK_UPDATE`.

First `register` issues an unguessable send token **and** a registration
secret, printing each once. Re-registering the same session requires the
registration secret and rotates both credentials; an existing token is never
reprinted. The control plane registers launched/resumed sessions directly and
places the send token in the swarm lead's brief. Every `send` verifies the
sender token, and `ack` verifies the recipient token. Structural identifiers
(from/to/conversation/correlation/task/swarm/message/by) match
`^[A-Za-z0-9_.:-]{1,64}$`; subject, body and every string in the structured
`data` payload are redacted before persistence and delivery. The unattended
permission gate denies managed sessions from invoking `iscp register` or
`iscp ack` themselves. `ACKNOWLEDGEMENT` is not accepted by `iscp send`: an
ack is an identity claim and only `iscp ack` proves the recipient's token. A
correlated reply settles its parent only when the sender is one of that
parent's recipients; correlated messages from third parties are delivered as
data without changing delivery state.

The gate also denies the whole archive family (`tar`, `gtar`, `bsdtar`,
`unzip`, `zip`, compressors and aliases) at the policy and argv boundaries.
Archive member names and tar transforms are not visible to path containment, so
managed sessions cannot create or extract archives — including a read-only
`tar -tf` listing or an abbreviated option such as `--xform`. Archive handling
requires an operator-approved policy extension.

## Plan file format

`plan <file>` accepts JSON. `name` is the only required top-level field.

```json
{
  "name": "Control plane docs",
  "tasks": [
    {
      "id": "t1",
      "description": "Write module A docs",
      "workstreamId": "ws-a",
      "class": "implementation",
      "dependsOn": [],
      "acceptanceCriteria": ["docs cover the public API"],
      "verification": ["pnpm run typecheck"],
      "priority": 60
    },
    {
      "id": "t2",
      "description": "Write module B docs",
      "workstreamId": "ws-a",
      "dependsOn": ["t1"],
      "class": "docs"
    }
  ],
  "contracts": [
    { "name": "state-schema", "definition": "state.json fields are additive only" }
  ]
}
```

Field defaults applied by `buildPlan` (a plan cannot override these):

| Field | Default |
|---|---|
| `id` (plan) | `prj_<base36 timestamp>` |
| `root` | `--dir`/cwd (resolved absolute) |
| `phases`, `contracts`, `sharedResourceOwners` | `[]` |
| task `dependsOn`, `requiredInputs`, `expectedOutputs`, `acceptanceCriteria`, `verification` | `[]` |
| task `resources` | `{}` |
| task `priority` | `50` |
| task `class` | `"general"` (13 classes: `explore`, `research`, `architecture`, `implementation`, `review`, `security`, `testing`, `design`, `ui`, `docs`, `devops`, `integration`, `general`) |
| task `status` | forced `"planned"` — a plan can never pre-mark work done |
| task `attempts` | `0` |

Validation is applied to the raw JSON before normalization, and again to the
persisted plan when `run` loads saved state. Task `id` is required, must be a
string, unique, and may not be `__proto__`, `constructor` or `prototype`
(reserved — they would corrupt the state dictionary). Ids, descriptions,
`dependsOn`, `requiredInputs`, `expectedOutputs`, `acceptanceCriteria`,
`verification`, resource paths/globs/shared values, phases, contracts and
shared-resource owners must have the declared string/array/object shapes;
malformed plans are caller errors (exit `2`). A plan `root`, when supplied,
must resolve inside the project directory. Every `verification` entry must be
a simple, non-compound test/lint/build command — shell chaining, substitution,
redirection and interpreter one-liners are rejected before execution. Commands
are re-checked against the permission policy immediately before integration
execution. Workstream ids are derived from `workstreamId` values and resource
claims; tasks without one land in a generated general workstream.

## Configuration (`SwarmConfig`)

`--config <file>` overlays JSON onto `DEFAULT_CONFIG`. Current keys, defaults
and whether any code reads them:

| Key | Default | Status |
|---|---|---|
| `maxConcurrentSessions` | `4` | enforced — global cap on `running`/`review` swarms |
| `maxConcurrentSessionsPerProject` | `3` | enforced — per-project cap |
| `maxConcurrentRequestsPerProvider` | `3` | enforced indirectly — saturated providers are excluded from the next model route (`saturatedProviders` → `route({ excludeProviders })`) |
| `maxConcurrentPaidRequests` | `1` | **enforced** — `startSwarm` defers a paid launch (swarm stays `planned`, logged `swarm.deferred.paid-limit`) when the cap is already met |
| `maxRetries` | `2` | enforced — model-switch and session-resume cap |
| `sessionIdleTimeoutMs` | `1 800 000` (30 min) | enforced — idle swarms are blocked and interrupted |
| `modelRecoveryCheckIntervalMs` | `60 000` | enforced — free-model recovery cadence in the `run` loop |
| `modelCooldownMs` | `120 000` | **inert** — never read (cooldowns come from `RouterOptions`) |
| `stateDir` | `".opencode-swarm"` | enforced (leading `./` stripped); validated at store construction to resolve inside the project root, rejecting traversal, absolute escapes and symlink escapes. The configured directory (and its per-worktree copies) is treated as coordination state by the permission gate; `doctor` warns when a custom value is missing from `.gitignore` |
| `swarmLeadAgent` | `"swarm-lead"` | enforced — agent used for every swarm session; `doctor` checks it |
| `useWorktrees` | `true` | enforced — one worktree per workstream when a project id resolves |
| `worktreeRoot` | undefined | **inert** — never read |
| `pollIntervalMs` | `2 000` | enforced — monitor loop cadence |
| `usageProviderId` | undefined | enforced when set — provider id bound to `go` usage windows; otherwise they are labelled `unknown` |

Unknown overlay keys are accepted and ignored.

## State layout and lifecycle

State lives at `<projectRoot>/<stateDir>/<projectId>/` (`stateDir` defaults to
`.opencode-swarm`; `projectId` falls back to `default` when the root cannot be
resolved to a registered OpenCode project — `plan`/`run` attempt registration
first, see
[Project registration](#project-registration));
the full tree and `RuntimeState` fields are documented in
[swarm-architecture.md](swarm-architecture.md#persistent-state-layout). The
store appends the state directory to `.git/info/exclude` on init, so
coordination state stays out of version control **locally**. That file is not
shared with collaborators: when using a custom `stateDir`, add `<stateDir>/`
to the project's own `.gitignore` as well (`doctor` warns if it is missing).
The permission gate protects the configured state directory in every managed
worktree, and denies shell/edit access to `iscp/registry`,
`iscp/messages.jsonl`, `state.json`, `decisions.jsonl`, `model-decisions.jsonl`
and `brief.md` regardless of the directory name. It also denies archive
extraction, so a staged file cannot be transformed into a registry credential
or an absolute path outside the managed roots.

State transitions (what the CLI actually drives):

| Entity | Transitions | Driven by |
|---|---|---|
| Task | `planned → ready → running → review → completed`; `blocked`/`failed` on a blocked/failed or incomplete handoff; `review → ready`/`planned` after a failed integration | `Scheduler.recompute()`, `applyHandoff`, `integrateAll` — work stays in `review` until its branch actually merges |
| Workstream | `planned/ready → running → review → completed`; `failed`/`blocked` on integration or handoff failure | run loop, handoff collection, integration; marked `completed` only when every task is `completed`/`cancelled` and no sibling swarm is open |
| Swarm | `planned → running → review → completed`; `failed` (integration failure, retries exhausted); `blocked` (idle timeout or blocked handoff) | `startSwarm`, `collectHandoff`, `integrateAll`, `handleFailure`, `monitor` |

Every transition worth auditing lands in `decisions.jsonl`
(`swarm.started`, `swarm.report`, `swarm.model.failure|deferred|escalated`,
`swarm.idle.timeout`, `swarm.session.resumed`, `permission.decided|skipped`,
`integration.merged|rejected|conflict`, …); every routing decision lands in
`model-decisions.jsonl`.

## Recovery procedures

**Restart after a crash or Ctrl-C.** Re-run `opencode-swarm run`. State is
reloaded from `state.json`; `epoch` was incremented on the previous exit, so
recovery never re-runs completed work. Swarms already `running` are not
relaunched (launch requires `planned`) — the loop adopts them: `monitor`
keeps collecting their reports.

**Interrupted session (killed, compaction crash, server restart).**
Automatic: `detectInterruption` spots `outcome: "interrupted"` (or a vanished
session record) and `resumeSession` creates a fresh session from persisted
state — brief, progress reports and handoff are re-attached, completed work
is not repeated, `resumes` increments. After `maxRetries` (2) interruptions
the swarm is marked `failed` with a `Session interrupted repeatedly`
blocker (`needsDecision: true`).

**Rate limit / quota exhaustion.** Cooldowns and escalation rules are in
[model-routing.md](model-routing.md#taxonomy-table--cooldown-escalation-manager-action-recovery).
Operationally: the loop re-checks every `modelRecoveryCheckIntervalMs`
(60 s) automatically; to inspect on demand:

```bash
node ./src/cli.ts recover
# Recovered: none
# Still limited: opencode-go/minimax-m3.1-flash-free
# Active swarms: 0
```

**Idle swarm (blocked).** A swarm with no progress for 30 min is paused:
status `blocked`, session interrupted, blocker recorded. There is **no CLI
command to resume it** — inspect with `status`, then either re-plan (fresh
state) or edit `state.json` (set the swarm back to `planned` with a cleared
blocker) and re-run. Treat manual edits as a last resort: `state.json` is the
single source of truth.

**Failed integration.** The merge is aborted, the swarm becomes `failed`
with an `Integration failed` blocker, and its staged tasks move from `review`
back to `ready`/`planned` with the same blocker instead of being silently left
completed. The record is in `state.json → integration[]` plus
`decisions.jsonl` (`integration.conflict` / `integration.rejected`). Conflicts
are never resolved automatically: fix the branch by hand (or let the
responsible swarm redo it after a re-plan), then re-run. Failed swarms are not
relaunched automatically.

**Blocked handoff.** A `blocked`/`failed` handoff, or any handoff with an
unresolved `needsDecision` blocker, is never integrated. The swarm is marked
`blocked`/`failed`, its tasks stay blocked, and `run` exits `1` instead of
waiting for the full `--max-minutes` budget. Integration also compares every
candidate against all other swarms with a handoff in `review` or `completed`,
including branches merged earlier in the same pass. `integrateAll()` skips any
swarm with an existing `merged` record, so a later tick cannot replay
validation or duplicate audit records; swarms already `completed` are kept for
that overlap comparison only.

**Unreachable server.** Every command exits `1` with the connection error.
Restart the server (`opencode serve --service`), confirm with `doctor`,
re-run.

**Inspecting a run.**

```bash
node ./src/cli.ts status          # task counts + swarm records
node ./src/cli.ts report          # markdown report at <stateDir>/...
tail -n 20 .opencode-swarm/<projectId>/decisions.jsonl
node ./src/cli.ts iscp health     # message stalls/deadlocks
```

## Verification

```bash
cd swarm
pnpm run typecheck    # expect: no output (clean)
pnpm test             # expect: 132 pass / 0 fail
```

Expected tail of `pnpm test` (node `--test`, spec reporter):

```
ℹ tests 132
ℹ pass 132
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
```

The suite covers the planner, scheduler, router, swarm manager (launch,
monitor, interruption/resume, failure handling, no-route blocking), permission
gate, integration, coordinator, reporter redaction and ISCP against
`test/mock.ts` (`MockOpenCodeClient`) — not against a live server.

The permission allow list intentionally auto-approves `node --test
<contained-file>`, `pnpm test` and `pnpm install` as **verification/dependency
execution by design**. They remain subject to containment and risk checks; this
is not general permission to run arbitrary scripts or network-fetching
commands. Archive creation/extraction is explicitly outside that exception:
`tar`/`unzip` and their aliases are denied for managed sessions; an operator
policy extension is required.

## Known limits

- **`run` terminates on completion — and fails honestly.** Collecting a
  handoff stages its workstream's tasks in `review`; they become `completed`
  only after integration merges the branch. The loop prints
  `Execution finished.` and exits `0` only when **every** task is `completed`
  or `cancelled` and no swarm is active. It exits `1` for failed/blocked
  swarms, blocked tasks, failed integrations, unresolved `needsDecision`
  blockers, and when the `--max-minutes` budget expires with work outstanding
  (printing `Incomplete: …` and the resume command). A blocked handoff no
  longer waits four hours for the budget to expire.
- **No CLI resume for `blocked`/`failed` swarms** — `recover` reports
  `running` swarms only; manual state edit or re-plan is required.
- **A missing `--config` file is silently ignored** (defaults apply, no
  warning).
- **Archive handling is unavailable to managed sessions.** `tar`/`unzip` and
  aliases are denied; an operator-approved policy extension is required, and
  that operator owns validation of archive member paths because the permission
  gate cannot inspect them.
- **`doctor`/`models` share the resolved project id** with `plan`/`run`/
  `recover` (without registering one), so cooldowns recorded by `run` are
  visible in `doctor` for every project. They fall back to `<stateDir>/default/`
  only when the root has no registered project id.
- **ISCP delivery path** is covered by the mock test suite (mandatory sender
  auth, recipient ack auth, rotation, redaction, retry and restart) plus a
  previously observed live exchange between two real sessions. The legacy
  `messages/<recipient>.jsonl` relay and `events.jsonl` were removed rather
  than left half-wired.
- **Legacy ISCP registry records have no registration secret.** CLI
  re-registration of such a session fails closed (`2`); there is no backfill
  that would invent a secret an operator does not know. The control plane's
  internal registration rotates both credentials on the next launch/resume, or
  the stale registry file can be removed and a fresh registration performed.
- **No spend tracking, no branch push, no automatic conflict resolution.**
