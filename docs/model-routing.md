# Model routing — free-first policy

Scope: `swarm/src/router.ts` (`ModelRouter`), with failure classification from
`swarm/src/swarm.ts` (`classifyProviderError`, `extractResetTime`) and
`swarm/src/ocapi.ts` (`classifyFailure`).

Last verified: 2026-11-29 against the source and the tests in `swarm/test/`
(132 tests, all passing). The catalogue and usage-limit discovery was
additionally exercised against a live OpenCode server v2.3.0 via `doctor` and
`models`. Anything not covered by a test or a live run is marked as such.

## Discovery — never hardcoded

The catalogue is read live from OpenCode on every `load()`/`refresh()`:

| Input | Source | Used for |
|---|---|---|
| Model catalogue | `GET /api/model` (`client.listModels`) | Candidate list, cost, context limits, capabilities, status. |
| Provider usage limits | `GET /api/experimental/usage/limits` (`client.usageLimits` → `usageSnapshots`) | Provider-level quota blocks; percentages only. |
| Agent default models | `GET /api/agent` (`client.listAgents`) | `agentPreferred()` — the model an agent declares in its config is a strong preference signal. |

Two tests assert this explicitly: *"the catalogue is read live, not
hardcoded"* and *"an empty catalogue yields an unavailable decision, never a
hardcoded model"* (`router.test.ts`). No model id is written down in the
router. When nothing is usable, `route()` returns `available: false` with no
`selected` model; `startSwarm()` blocks the workstream instead of launching a
session, and model switching is deferred rather than inventing a target.

Usage normalisation (`ocapi.usageSnapshots`): `go` windows are bound to the
provider id supplied in `SwarmConfig.usageProviderId` (or `unknown` when the
caller has not discovered one); `budgets` entries become a `budget` window with
`percent = (limit - remaining) / limit` and `limited = remaining <= 0`.
`RoutingDecision.usageSnapshot` carries percentages only — no credentials.

## Free vs paid

`isFreeModel(model)`: the `cost` array must be **non-empty**, and every
`input`, `output`, `cache.read`, `cache.write` must be `0` (missing fields
default to 0). An empty/absent `cost` is *not* free (it is priced as
`+∞` by `modelPrice`, which uses `cost[0].input + cost[0].output`).

## Availability filter and sort

`availability(taskClass, contextNeed)` keeps a model only when:

- `type` is `undefined` or `"chat"` (only chat models are routable),
- `enabled !== false`,
- `status` is `undefined`, `"active"` or `"beta"`,

then sorts **free first**, then suitability descending, then model id
ascending.

Usability (`isUsable`) is checked on top:

1. **Provider-level quota** — if any usage snapshot matches the model's
   `providerID` with `limited: true`, every model of that provider is
   unavailable (`reason: "provider quota exhausted (<window> <percent>%)"`),
   regardless of that model's own history.
2. **Permanently disabled** — `invalid_model` failures set `disabled`.
3. **Active cooldown** — `cooldownUntil > now`.

Rejections are collected into `RoutingDecision.rejected[]`
(`{ model, reason }`), and models with suitability `0` are rejected as
*"not suitable for task class"*.

## Suitability scoring (0..100)

`suitability(model, taskClass, contextNeed)` is property-based — renaming or
adding models never requires a code change.

**Inputs:** `model.id`, `model.family`, `model.name` (lowercased haystack),
`model.limit.context`, `model.capabilities.tools`, `model.cost`, the task
class profile, and the estimated context need.

**Hard zeroes (score 0):**

- the class profile requires tools (all 13 classes do) and
  `capabilities.tools === false`;
- `contextNeed > 0` and `0 < limit.context < contextNeed`.

**Otherwise:** start at 40, then

| Term | Formula |
|---|---|
| Context capacity | `min(1, log10(context) / log10(2_000_000)) × 25 × profile.context` (log-normalised, so 1M is not 100× better than 200k) |
| Family trait — speed | `/flash\|lite\|mini\|small\|lightning\|beam\|inkling/` → `18 × profile.speed` |
| Family trait — reasoning | `/pro\|max\|ultra\|opus\|sonnet\|reasoner\|thinking/` → `22 × profile.reasoning` |
| Family trait — code | `/code\|coder\|dev/i` → `18 × profile.code` |
| Family trait — vendor list | `/deepseek\|qwen\|glm\|kimi\|mimo\|longcat\|minimax\|nemotron\|gpt\|gemini\|claude\|grok\|mistral/` → `6 × profile.reasoning` |
| Paid capability allowance | `+4` when `price > 0` (paid models get a small bump; free still wins when suitability is comparable) |

Clamped to `[0, 100]` and rounded. Each `TaskClass` has its own
`CLASS_PROFILE` weights for `context` / `reasoning` / `speed` / `code`
(e.g. `implementation` = 0.7 / 0.6 / 0.3 / 0.9; `review` = 0.7 / 0.9 / 0.2 /
0.5; all classes have `toolsRequired: true`).

**Context need** (`estimateContext(task)`) =
`(32_000 + 2_000 × acceptanceCriteria.length + 2_000 × verification.length) ×
(0.6 + profile.context)`, rounded.

## Routing policy (priority order)

`route(task, opts)` always returns a `RoutingDecision` — it never throws for a
routing problem, so callers can escalate with full context. `preferFree`
defaults to `true`; the swarm manager always passes `true`.

Options accepted per call: `preferredModel`, `agent`, `swarmId`, `preferFree`,
and `excludeProviders` — provider ids to leave out entirely (filtered before
usability checks, so they do not even appear in `rejected[]`). The swarm
manager passes `excludeProviders: saturatedProviders(state,
maxConcurrentRequestsPerProvider)` at launch, which is how the per-provider
concurrency cap is enforced.

1. **Build the candidate set** — `availability(class, contextNeed)` minus
   `excludeProviders`, filtered by usability and `suitability > 0`.
2. **Free first** (when `preferFree`):
   - an agent/plan-preferred model that is free **and** usable →
     reason `agent-preference`;
   - otherwise the best free model with `suitability >= minFreeSuitability`
     (30), falling back to the top free candidate → reason `free-preferred`,
     **or** `free-alt` when a preferred free model was expected but is
     unusable (another free model took its place).
3. **Paid fallback** — no usable free model:
   - paid candidates sorted by price ascending, then suitability descending;
   - the cheapest suitable paid model is the baseline;
   - **escalation**: a stronger paid model is chosen instead when
     `suitability >= cheapest.suitability + 15` **and**
     `price <= cheapest.price × paidEscalationFactor` (6) → reason
     `paid-escalation`;
   - otherwise reason `free-unavailable` (when `preferFree`, the normal case)
     or `paid-fallback` (only when `preferFree: false` was passed
     explicitly). The detail string lists every blocked free model with its
     reason and the earliest recovery time.
4. **Nothing usable at all** — terminal failure: `available: false`, no
   `selected` model, reason `no-route`. `startSwarm()` records a blocker and
   leaves the workstream blocked; model switching is deferred. The detail
   names the highest-ranked discovered candidate only for diagnosis — it is
   never launched.

### `RoutingReason` values (exact, from `types.ts`)

| Value | Emitted by `router.route()` today? |
|---|---|
| `free-preferred` | yes — best usable free model selected |
| `free-alt` | yes — preferred free model unusable, another free model chosen |
| `free-unavailable` | yes — no usable free model (paid fallback used) |
| `free-inadequate` | no — declared in the type, not produced by current code |
| `quota-exhausted` | no — declared, not produced |
| `rate-limited` | no — declared, not produced |
| `provider-outage` | no — declared, not produced |
| `auth-error` | no — declared, not produced |
| `invalid-model` | no — declared, not produced |
| `context-overflow` | no — declared, not produced |
| `paid-fallback` | yes — only when `route()` is called with `preferFree: false` |
| `paid-escalation` | yes — stronger paid model chosen under the escalation rule |
| `agent-preference` | yes — the agent-declared free model is usable |
| `recovery-to-free` | no — declared, not produced |
| `no-route` | yes — terminal failure; no model selected or launched |

Router options (`RouterOptions`, constructor argument). The CLI never passes
them, so these defaults always apply:

| Option | Default | Used? |
|---|---|---|
| `minFreeSuitability` | 30 | yes — free-model selection threshold |
| `minPaidSuitability` | 35 | **no** — set but never read |
| `rateLimitCooldownMs` | 120_000 | yes — rate-limit and auth-error cooldowns |
| `outageCooldownMs` | 600_000 | yes |
| `networkCooldownMs` | 30_000 | yes |
| `quotaCooldownMs` | 3_600_000 | yes — quota with no known reset time |
| `paidEscalationFactor` | 6 | yes — escalation price ceiling |

## Failure taxonomy

Two classifiers feed one taxonomy (`FailureClass`):

- **`classifyProviderError(message)`** (`swarm.ts`) — matches provider error
  text from session messages. Checks run **in this order**:

  | # | Condition (case-insensitive substring) | Class |
  |---|---|---|
  | 1 | contains `429` or `rate limit` **and** (`quota`, `usage limit` or `insufficient_quota`) | `quota_exhausted` |
  | 1b | contains `429` or `rate limit` (otherwise) | `rate_limited` |
  | 2 | `401`, `403`, `unauthorized`, `forbidden`, `api key` | `auth_error` |
  | 3 | `context length`, `context_length`, `too many tokens`, `maximum context` | `context_overflow` |
  | 4 | `model` **and** (`not found`, `does not exist`, `invalid model`) | `invalid_model` |
  | 5 | `econnrefused`, `enotfound`, `etimedout`, `network`, `socket` | `network_error` |
  | 6 | `overloaded`, `503`, `502`, `service unavailable`, `upstream` | `provider_outage` |
  | 7 | anything else | `unknown` |

  A test pins these seven mappings (`classifyProviderError maps provider
  strings onto the failure taxonomy`).

- **`classifyFailure(status, body)`** (`ocapi.ts`) — HTTP-level: 401/403 →
  `auth_error`; 429 with `quota`/`limit reached`/`insufficient` →
  `quota_exhausted`, else `rate_limited`; `context` + `length`/`too long`/
  `overflow` → `context_overflow`; `model` + `not found`/`invalid`/`unknown
  model` → `invalid_model`; `econnrefused`/`enotfound`/`econnreset`/`socket
  hang up` → `network_error`; `overloaded`/`service unavailable`/`502`/`503`
  → `provider_outage`; else `unknown`. It runs on every non-2xx API response
  and on transport errors (timeouts are forced to `network_error`).

### Taxonomy table — cooldown, escalation, manager action, recovery

Cooldown values are those applied by `ModelRouter.recordFailure`
(`router.ts`); "paid escalation justified" is `PAID_JUSTIFIED` in the same
file; "manager action" is `SwarmManager.handleFailure` (`swarm.ts`).

| Failure class | Cooldown applied by `recordFailure` | Paid escalation justified? | Manager action on detection | Recovery |
|---|---|---|---|---|
| `quota_exhausted` | until the provider-reported reset time (`extractResetTime`), else **3_600_000 ms (1 h)** | **yes** | not deferred → re-route; switch the session's model (another free model first; paid only when escalation is justified) | `recover()` clears it once `max(cooldownUntil, resetsAt)` has passed; provider snapshot re-read |
| `rate_limited` | **120_000 ms (2 min)** (`rateLimitCooldownMs`) | no | not deferred → re-route; paid is blocked unless escalation is justified, so it stays on free | same as above |
| `auth_error` | **120_000 ms (2 min)** (`rateLimitCooldownMs` — note `COOLDOWN_BY_CLASS.auth_error` = 1 h is shadowed by the switch) | no | **deferred** (`DEFER_CLASSES`): wait out the cooldown, no switch, no spend | cooldown expiry; fixing credentials is a manual prerequisite |
| `network_error` | **30_000 ms** (`networkCooldownMs`) | no | **deferred** | cooldown expiry |
| `invalid_model` | **24 h** (`COOLDOWN_BY_CLASS.invalid_model`) **and the model is permanently disabled** | no | not deferred → re-route; the disabled model is filtered out of availability | manual only — `disabled` is never cleared by `recover()` |
| `provider_outage` | **600_000 ms (10 min)** (`outageCooldownMs`) | no | **deferred** | cooldown expiry |
| `context_overflow` | **0** (no cooldown) | no | **deferred** | immediate re-attempt on the next tick; the model itself stays usable |
| `unknown` (default) | **60_000 ms** (`COOLDOWN_BY_CLASS.unknown`) | **yes** | not deferred → re-route; may switch to paid because escalation is justified | cooldown expiry |

`recordFailure` also increments the per-model `failures` counter, stamps
`lastFailureAt`, and persists `models.json`. Its return value
(`{ escalate, reason, cooldownUntil }`) is what the manager consults:
`escalate` is `true` **only** for `quota_exhausted` and `unknown`.

`extractResetTime` reads a provider-reported reset from the error text:
ISO timestamp (`resets at 2026-11-16T00:00:00Z`), epoch seconds or
milliseconds (`resets_at=…`), or a relative delay (`try again in 42 seconds`
→ now + 42 s). A test covers all three forms.

## Paid fallback and escalation rules

- **Fallback** happens only when no free model is usable. It picks the
  lowest-cost suitable paid model (price = first cost entry's input + output).
- **Escalation** additionally requires `suitability >= cheapest + 15` and
  `price <= cheapest × 6`. Reason recorded: `paid-escalation`.
- **Spend gates in the session manager** (`handleFailure`), applied in order:
  1. `swarm.resumes >= maxRetries` (default 2) → the swarm is marked
     `failed` with a `needsDecision` blocker; no further switching.
  2. Failure class in `DEFER_CLASSES` (`network_error`, `provider_outage`,
     `auth_error`, `context_overflow`) → log `swarm.model.deferred` and wait.
     Paid spend would not fix these.
  3. Re-route free-first; if the router returns the **same** model → defer
     ("no alternative model available yet").
  4. If the new decision is paid **and** `recordFailure` did not justify
     escalation → defer ("paid spend is not justified for this failure
     class").
  5. Otherwise `POST /api/session/<id>/model` switches the session, a `steer`
     prompt tells the lead to continue from where it stopped (context is
     preserved — the session is resumed, not recreated), `swarm.resumes`
     increments, and `swarm.escalatedModel` / `escalationReason` are
     recorded.
- A test pins the split: *quota exhaustion escalates to paid and the session
  resumes*; *a transient network failure does not switch the model*; *a
  rate-limited free model does not justify paid spend on its own*.

There is no spend accounting: `SwarmConfig` carries no budget key at all.
The *concurrency* of paid work is capped, though — `startSwarm` defers a paid
launch when `maxConcurrentPaidRequests` (default 1) paid swarms are already
running, so paid spend is bounded by concurrency rather than by a budget.

## Free-model recovery

`recover()` runs over the persisted per-model state:

1. Skip `disabled` models; skip models with neither `cooldownUntil` nor
   `resetsAt`.
2. `readyAt = max(cooldownUntil, resetsAt)`. Still in the future → listed in
   `stillLimited`.
3. Otherwise clear `cooldownUntil`, `resetsAt`, `failureClass`, reset
   `failures` to 0 → listed in `recovered`; state is persisted.
4. If anything recovered, the usage-limit snapshot is re-read so a
   provider-level reset is noticed too.

Triggers:

- **`run` loop**, step 5, every `modelRecoveryCheckIntervalMs`
  (default 60_000 ms) — recovered models are logged and the catalogue is
  refreshed (`router.refresh()`), after which the free-first policy naturally
  prefers them again.
- **`opencode-swarm recover`** — prints `Recovered:` and `Still limited:`
  explicitly.

`recover()` never clears `disabled` (permanent `invalid_model`), so a broken
model id requires manual intervention in `models.json`.

## Persistence

`<stateDir>/models.json` (`RouterState`):

```json
{
  "models": {
    "<providerID>/<id>": {
      "failures": 1,
      "lastFailureAt": 1794787200000,
      "cooldownUntil": 1794787320000,
      "failureClass": "rate_limited",
      "resetsAt": null,
      "disabled": false
    }
  },
  "updatedAt": 1794787200000
}
```

Every routing decision is also appended to `<stateDir>/model-decisions.jsonl`
by the swarm manager (`logRoutingDecision`), and every model-failure /
deferral / escalation event to `<stateDir>/decisions.jsonl`
(`swarm.model.failure`, `swarm.model.deferred`, `swarm.model.escalated`).

## Known limits / not yet verified live

- **Routing decisions are tested against `MockOpenCodeClient`, not a live
  provider.** The discovery endpoints (`/api/model`, usage limits, `/api/agent`)
  were exercised against a live OpenCode server v2.3.0 via `doctor`/`models`,
  but no real model was ever selected, switched or failed over in this run.
  The mock's catalogue shape (four models) is a simplification of the real one.
- **Eight `RoutingReason` values are declared but never produced** (table
  above); consumers must handle them because the type allows them, but no
  current code path emits them.
- **`minPaidSuitability` is inert** — defined with a default (35), never read.
- **`auth_error` cooldown** comes from `rateLimitCooldownMs` (2 min), while
  the unused `COOLDOWN_BY_CLASS` table says 1 h — the table entry is dead
  code; the effective value is the 2-minute one.
- **No cost accounting** — nothing tracks or caps spend in currency terms.
  Paid *concurrency* is capped (`maxConcurrentPaidRequests`), which bounds
  spend indirectly.
- **`opencode-swarm models`** prints the routing table for the fixed class
  `implementation` only (hardcoded in `cmdModels`).
