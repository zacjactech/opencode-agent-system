/**
 * Free-first intelligent model router.
 *
 * Policy, in order:
 *   1. the best available *free* model that suits the task,
 *   2. otherwise the lowest-cost suitable paid model,
 *   3. otherwise a higher-capability paid model, when the task class justifies it.
 *
 * Model availability is never hardcoded: the catalogue is read live from the
 * OpenCode provider/model endpoint on every refresh, and provider quota
 * information is read from the usage-limits endpoint. Failures are classified
 * so that a transient rate limit never escalates into paid spend.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

import type {
  FailureClass,
  ModelAvailability,
  ModelInfo,
  ModelRef,
  RoutingDecision,
  RoutingReason,
  Task,
  TaskClass,
  UsageSnapshot,
} from "./types.ts";
import { modelKey } from "./types.ts";
import type { OpenCodeClient } from "./ocapi.ts";

export interface RouterOptions {
  /** Minimum suitability a free model must reach to be used. */
  minFreeSuitability?: number;
  /** Minimum suitability before a paid model is acceptable. */
  minPaidSuitability?: number;
  /** Cooldown applied after a rate limit. */
  rateLimitCooldownMs?: number;
  /** Cooldown applied after a provider outage. */
  outageCooldownMs?: number;
  /** Cooldown applied after a network failure. */
  networkCooldownMs?: number;
  /** Cooldown applied when a quota is exhausted and no reset time is known. */
  quotaCooldownMs?: number;
  /** Surcharge over the cheapest paid model before a stronger one is used. */
  paidEscalationFactor?: number;
}

export interface ModelState {
  cooldownUntil?: number;
  failureClass?: FailureClass;
  resetsAt?: number;
  /** Permanently unusable (invalid model id, revoked access). */
  disabled?: boolean;
  /** Number of consecutive failures. */
  failures: number;
  lastFailureAt?: number;
}

interface RouterState {
  models: Record<string, ModelState>;
  updatedAt: number;
}

const CLASS_PROFILE: Record<
  TaskClass,
  { context: number; reasoning: number; speed: number; code: number; toolsRequired: boolean }
> = {
  explore: { context: 0.2, reasoning: 0.3, speed: 0.6, code: 0.1, toolsRequired: true },
  research: { context: 0.4, reasoning: 0.4, speed: 0.3, code: 0.1, toolsRequired: true },
  architecture: { context: 0.8, reasoning: 0.8, speed: 0.1, code: 0.2, toolsRequired: true },
  implementation: { context: 0.7, reasoning: 0.6, speed: 0.3, code: 0.9, toolsRequired: true },
  review: { context: 0.7, reasoning: 0.9, speed: 0.2, code: 0.5, toolsRequired: true },
  security: { context: 0.7, reasoning: 0.9, speed: 0.1, code: 0.5, toolsRequired: true },
  testing: { context: 0.6, reasoning: 0.6, speed: 0.4, code: 0.8, toolsRequired: true },
  design: { context: 0.5, reasoning: 0.5, speed: 0.4, code: 0.2, toolsRequired: true },
  ui: { context: 0.6, reasoning: 0.5, speed: 0.4, code: 0.7, toolsRequired: true },
  docs: { context: 0.4, reasoning: 0.3, speed: 0.6, code: 0.1, toolsRequired: true },
  devops: { context: 0.6, reasoning: 0.6, speed: 0.3, code: 0.6, toolsRequired: true },
  integration: { context: 0.7, reasoning: 0.7, speed: 0.2, code: 0.5, toolsRequired: true },
  general: { context: 0.5, reasoning: 0.5, speed: 0.4, code: 0.4, toolsRequired: true },
};

/** Cooldown durations by failure class. */
const COOLDOWN_BY_CLASS: Record<FailureClass, number> = {
  quota_exhausted: 60 * 60_000,
  rate_limited: 120_000,
  auth_error: 60 * 60_000,
  network_error: 30_000,
  invalid_model: 24 * 60 * 60_000,
  provider_outage: 10 * 60_000,
  context_overflow: 0,
  unknown: 60_000,
};

/**
 * Failures for which paid spend is justified *without first exhausting the
 * free alternatives*. Everything else is either transient (wait and retry) or
 * a problem that a different model would not solve.
 */
const PAID_JUSTIFIED: FailureClass[] = ["quota_exhausted", "unknown"];

export function isFreeModel(model: ModelInfo): boolean {
  const cost = model.cost ?? [];
  if (cost.length === 0) return false;
  return cost.every(
    (c) =>
      (c.input ?? 0) === 0 &&
      (c.output ?? 0) === 0 &&
      (c.cache?.read ?? 0) === 0 &&
      (c.cache?.write ?? 0) === 0,
  );
}

export function modelPrice(model: ModelInfo): number {
  const cost = model.cost?.[0];
  if (!cost) return Number.POSITIVE_INFINITY;
  return (cost.input ?? 0) + (cost.output ?? 0);
}

/**
 * Score how well a model suits a task class, 0..100.
 *
 * Deliberately property-based (context size, tool support, family traits) so
 * that renaming or adding models never requires a code change.
 */
export function suitability(model: ModelInfo, cls: TaskClass, contextNeed = 0): number {
  const profile = CLASS_PROFILE[cls] ?? CLASS_PROFILE.general;
  const context = model.limit?.context ?? 0;
  const tools = model.capabilities?.tools !== false;
  if (profile.toolsRequired && !tools) return 0;
  if (contextNeed > 0 && context > 0 && context < contextNeed) return 0;

  const haystack = `${model.id} ${model.family ?? ""} ${model.name ?? ""}`.toLowerCase();
  let score = 40;

  // Context capacity, log-normalised so 1M is not 100x better than 200k.
  if (context > 0) {
    const norm = Math.min(1, Math.log10(context) / Math.log10(2_000_000));
    score += norm * 25 * profile.context;
  }

  // Family traits.
  const traits: { key: RegExp; weight: number; profile: "reasoning" | "speed" | "code" }[] = [
    { key: /flash|lite|mini|small|lightning|beam|inkling/, weight: 18, profile: "speed" },
    { key: /pro|max|ultra|opus|sonnet|reasoner|thinking/, weight: 22, profile: "reasoning" },
    { key: /code|coder|dev/i, weight: 18, profile: "code" },
    { key: /deepseek|qwen|glm|kimi|mimo|longcat|minimax|nemotron|gpt|gemini|claude|grok|mistral/, weight: 6, profile: "reasoning" },
  ];
  for (const trait of traits) {
    if (trait.key.test(haystack)) score += trait.weight * profile[trait.profile];
  }

  // A cheap model should not be chosen for a task that needs deep reasoning
  // just because it is free — but it is still better than nothing when the
  // alternative is paid.
  const price = modelPrice(model);
  if (price > 0) {
    // Paid models get a small capability allowance; the router still prefers
    // free when suitability is comparable.
    score += 4;
  }

  return Math.max(0, Math.min(100, Math.round(score)));
}

/** Rough context requirement for a task, in tokens. */
export function estimateContext(task: Pick<Task, "class" | "acceptanceCriteria" | "verification">): number {
  const profile = CLASS_PROFILE[task.class] ?? CLASS_PROFILE.general;
  const base = 32_000;
  const sized = base + (task.acceptanceCriteria?.length ?? 0) * 2_000 + (task.verification?.length ?? 0) * 2_000;
  return Math.round(sized * (0.6 + profile.context));
}

export class ModelRouter {
  private readonly client: OpenCodeClient;
  private readonly statePath: string;
  private readonly options: Required<RouterOptions>;

  private catalog: ModelInfo[] = [];
  private usage: UsageSnapshot[] = [];
  private state: RouterState = { models: {}, updatedAt: 0 };
  /** Agent-declared default models, used as a strong preference signal. */
  private agentModels = new Map<string, string>();
  private loaded = false;

  constructor(client: OpenCodeClient, stateDir: string, options: RouterOptions = {}) {
    this.client = client;
    this.statePath = join(stateDir, "models.json");
    this.options = {
      minFreeSuitability: options.minFreeSuitability ?? 30,
      minPaidSuitability: options.minPaidSuitability ?? 35,
      rateLimitCooldownMs: options.rateLimitCooldownMs ?? 120_000,
      outageCooldownMs: options.outageCooldownMs ?? 600_000,
      networkCooldownMs: options.networkCooldownMs ?? 30_000,
      quotaCooldownMs: options.quotaCooldownMs ?? 3_600_000,
      paidEscalationFactor: options.paidEscalationFactor ?? 6,
    };
  }

  /* ------------------------------ loading ------------------------------ */

  async load(): Promise<void> {
    await this.loadState();
    try {
      this.catalog = await this.client.listModels();
    } catch {
      this.catalog = [];
    }
    try {
      this.usage = await this.client.usageSnapshots();
    } catch {
      this.usage = [];
    }
    try {
      const agents = await this.client.listAgents();
      for (const a of agents) if (a.name && a.model) this.agentModels.set(a.name, a.model);
    } catch {
      /* agent catalogue is optional */
    }
    this.loaded = true;
  }

  async refresh(): Promise<void> {
    this.loaded = false;
    await this.load();
  }

  private async loadState(): Promise<void> {
    try {
      this.state = JSON.parse(await readFile(this.statePath, "utf8")) as RouterState;
    } catch {
      this.state = { models: {}, updatedAt: 0 };
    }
  }

  private async persistState(): Promise<void> {
    this.state.updatedAt = Date.now();
    await mkdir(join(this.statePath, ".."), { recursive: true });
    await writeFile(this.statePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  /* ---------------------------- inspection ---------------------------- */

  get models(): ModelInfo[] {
    return this.catalog;
  }

  get usageLimits(): UsageSnapshot[] {
    return this.usage;
  }

  get loadedCatalog(): boolean {
    return this.loaded;
  }

  modelState(ref: ModelRef): ModelState {
    return this.state.models[modelKey(ref)] ?? { failures: 0 };
  }

  isUsable(model: ModelInfo): { usable: boolean; reason?: string } {
    // Provider-level quota applies to every model of that provider, whether or
    // not this particular model has failed before.
    const providerLimited = this.usage.find(
      (u) => u.providerId === model.providerID && u.limited,
    );
    if (providerLimited) {
      return {
        usable: false,
        reason: `provider quota exhausted (${providerLimited.window} ${providerLimited.percent}%)`,
      };
    }

    const st = this.state.models[`${model.providerID}/${model.id}`];
    if (!st) return { usable: true };
    if (st.disabled) return { usable: false, reason: "permanently disabled" };
    if (st.cooldownUntil && st.cooldownUntil > Date.now()) {
      return { usable: false, reason: `${st.failureClass ?? "unknown"} cooldown until ${new Date(st.cooldownUntil).toISOString()}` };
    }
    return { usable: true };
  }

  /** Full availability picture for a task class, sorted best-first. */
  availability(taskClass: TaskClass, contextNeed = 0): ModelAvailability[] {
    const out: ModelAvailability[] = [];
    for (const model of this.catalog) {
      if (model.type !== undefined && model.type !== "chat") continue;
      if (model.enabled === false) continue;
      if (model.status && model.status !== "active" && model.status !== "beta") continue;
      const free = isFreeModel(model);
      const score = suitability(model, taskClass, contextNeed);
      const usability = this.isUsable(model);
      const resetsAt = this.state.models[`${model.providerID}/${model.id}`]?.resetsAt;
      out.push({
        model: { providerID: model.providerID, id: model.id },
        free,
        suitability: score,
        reason: usability.usable
          ? free
            ? "free tier"
            : "paid tier"
          : (usability.reason ?? "unavailable"),
        cooldownUntil: this.state.models[`${model.providerID}/${model.id}`]?.cooldownUntil,
        resetsAt,
        failureClass: this.state.models[`${model.providerID}/${model.id}`]?.failureClass,
      });
    }
    return out.sort((a, b) => {
      if (a.free !== b.free) return a.free ? -1 : 1;
      if (b.suitability !== a.suitability) return b.suitability - a.suitability;
      return a.model.id.localeCompare(b.model.id);
    });
  }

  /* ------------------------------ routing ------------------------------ */

  /**
   * Choose a model for a task. Always returns a decision (never throws for a
   * routing problem) so the caller can escalate with full context.
   */
  async route(
    task: Pick<Task, "id" | "class" | "acceptanceCriteria" | "verification" | "agent">,
    opts: {
      preferredModel?: ModelRef;
      agent?: string;
      swarmId?: string;
      preferFree?: boolean;
      /** Providers already at their concurrency limit — never selected. */
      excludeProviders?: string[];
    } = {},
  ): Promise<RoutingDecision> {
    if (!this.loaded) await this.load();
    const contextNeed = estimateContext(task);
    const cls = task.class;
    const preferred = opts.preferredModel ?? this.agentPreferred(opts.agent ?? task.agent);

    const excluded = new Set(opts.excludeProviders ?? []);
    const all = this.availability(cls, contextNeed).filter((a) => !excluded.has(a.model.providerID));
    const rejected: { model: ModelRef; reason: string }[] = [];

    const usable = all.filter((a) => {
      const usableNow = this.isUsable(this.find(a.model));
      if (!usableNow.usable) {
        rejected.push({ model: a.model, reason: usableNow.reason ?? "unavailable" });
        return false;
      }
      if (a.suitability <= 0) {
        rejected.push({ model: a.model, reason: "not suitable for task class" });
        return false;
      }
      return true;
    });

    const freeCandidates = usable.filter((a) => a.free);
    const paidCandidates = usable.filter((a) => !a.free);
    const preferFree = opts.preferFree !== false;

    // 1. Free-first.
    if (preferFree) {
      const preferredFree = preferred ? freeCandidates.find((c) => sameModel(c.model, preferred)) : undefined;
      const bestFree =
        preferredFree ??
        freeCandidates.find((c) => c.suitability >= this.options.minFreeSuitability) ??
        freeCandidates[0];

      if (bestFree) {
        // `free-alt` means: a free model was expected (agent preference or
        // plan preference) but is unusable, so another free model took its place.
        const preferredWasExpected = preferred !== undefined;
        const preferredUsable = preferred ? freeCandidates.some((c) => sameModel(c.model, preferred)) : false;
        const reason: RoutingReason = preferredFree
          ? "agent-preference"
          : preferredWasExpected && !preferredUsable
            ? "free-alt"
            : "free-preferred";
        return {
          at: Date.now(),
          taskId: task.id,
          swarmId: opts.swarmId,
          agent: opts.agent ?? task.agent,
          selected: bestFree.model,
          available: true,
          free: true,
          reason,
          detail: preferredFree
            ? `Agent-preferred model ${modelKey(bestFree.model)} is free and available (suitability ${bestFree.suitability}).`
            : reason === "free-alt"
              ? `Preferred free model ${modelKey(preferred!)} is unavailable; using alternative free model ${modelKey(bestFree.model)} (suitability ${bestFree.suitability}).`
              : `Best available free model for class "${cls}" (suitability ${bestFree.suitability}).`,
          rejected,
          usageSnapshot: this.usage[0],
        };
      }
    }

    // 3. Paid fallback — cheapest suitable paid model.
    const paidSorted = [...paidCandidates].sort((a, b) => {
      const pa = modelPrice(this.find(a.model));
      const pb = modelPrice(this.find(b.model));
      if (pa !== pb) return pa - pb;
      return b.suitability - a.suitability;
    });
    const cheapest = paidSorted[0];
    if (cheapest) {
      const price = modelPrice(this.find(cheapest.model));
      const cheapestPrice = price;
      // A materially stronger model is allowed when it costs little more.
      const stronger = paidSorted.find(
        (p) => p.suitability >= cheapest.suitability + 15 && modelPrice(this.find(p.model)) <= cheapestPrice * this.options.paidEscalationFactor,
      );
      const chosen = stronger ?? cheapest;
      const blockedFree = this.blockedModels().filter((b) => {
        const m = this.find(b.model);
        return suitability(m, cls, contextNeed) > 0;
      });
      const recovery = blockedFree
        .filter((b) => b.until)
        .sort((a, b) => (a.until ?? 0) - (b.until ?? 0))[0];
      return {
        at: Date.now(),
        taskId: task.id,
        swarmId: opts.swarmId,
        agent: opts.agent ?? task.agent,
        selected: chosen.model,
        available: true,
        free: false,
        reason: stronger ? "paid-escalation" : preferFree ? "free-unavailable" : "paid-fallback",
        detail: stronger
          ? `No free capacity available; escalated to ${modelKey(chosen.model)} (suitability ${chosen.suitability}) because the task class "${cls}" justifies the capability.`
          : `No usable free model for class "${cls}"` +
            (blockedFree.length
              ? ` (unavailable: ${blockedFree.map((b) => `${modelKey(b.model)} (${b.reason})`).join(", ")}` +
                (recovery ? `; earliest recovery ${new Date(recovery.until!).toISOString()}` : "") +
                ")"
              : "") +
            `; using lowest-cost suitable paid model ${modelKey(chosen.model)} (suitability ${chosen.suitability}).`,
        rejected,
        usageSnapshot: this.usage[0],
      };
    }

    // 4. Nothing usable. This is a terminal routing failure: no model is
    //    selected, and callers must not launch or switch a session. Candidate
    //    details stay in the decision for diagnosis, never as a hidden fallback.
    const candidate = all[0];
    return {
      at: Date.now(),
      taskId: task.id,
      swarmId: opts.swarmId,
      agent: opts.agent ?? task.agent,
      selected: undefined,
      available: false,
      free: false,
      reason: "no-route",
      detail: candidate
        ? `No usable model found for class "${cls}"; highest-ranked discovered candidate ` +
          `${modelKey(candidate.model)} was rejected. Routing requires manual intervention.`
        : `No models were discovered for class "${cls}"; routing requires manual intervention.`,
      rejected,
      usageSnapshot: this.usage[0],
    };
  }

  private find(ref: ModelRef): ModelInfo {
    return (
      this.catalog.find((m) => m.providerID === ref.providerID && m.id === ref.id) ?? {
        id: ref.id,
        providerID: ref.providerID,
        cost: [],
        limit: { context: 0, output: 0 },
        capabilities: { tools: true },
      }
    );
  }

  /** The model an agent declares in its configuration, if any. */
  agentPreferred(agent?: string): ModelRef | undefined {
    if (!agent) return undefined;
    const raw = this.agentModels.get(agent);
    if (typeof raw !== "string" || !raw) return undefined;
    const [providerID, ...rest] = raw.split("/");
    if (!providerID || rest.length === 0) return undefined;
    return { providerID, id: rest.join("/") };
  }

  /* --------------------------- failure handling ------------------------ */

  /**
   * Record a failure and decide whether the failure justifies paid spend.
   *
   * Returns `escalate` = true only when a paid model is a justified response.
   */
  async recordFailure(
    ref: ModelRef,
    failureClass: FailureClass,
    opts: { resetsAt?: number; detail?: string } = {},
  ): Promise<{ escalate: boolean; reason: string; cooldownUntil?: number }> {
    const key = modelKey(ref);
    const prev = this.state.models[key] ?? { failures: 0 };
    const failures = prev.failures + 1;

    let cooldownMs: number;
    switch (failureClass) {
      case "rate_limited":
        cooldownMs = this.options.rateLimitCooldownMs;
        break;
      case "provider_outage":
        cooldownMs = this.options.outageCooldownMs;
        break;
      case "network_error":
        cooldownMs = this.options.networkCooldownMs;
        break;
      case "quota_exhausted":
        cooldownMs = opts.resetsAt ? Math.max(0, opts.resetsAt - Date.now()) : this.options.quotaCooldownMs;
        break;
      case "auth_error":
        cooldownMs = this.options.rateLimitCooldownMs;
        break;
      case "invalid_model":
        cooldownMs = COOLDOWN_BY_CLASS.invalid_model;
        break;
      case "context_overflow":
        cooldownMs = 0;
        break;
      default:
        cooldownMs = COOLDOWN_BY_CLASS.unknown;
    }

    const cooldownUntil = cooldownMs > 0 ? Date.now() + cooldownMs : undefined;
    this.state.models[key] = {
      failures,
      lastFailureAt: Date.now(),
      cooldownUntil,
      failureClass,
      resetsAt: opts.resetsAt ?? prev.resetsAt,
      disabled: failureClass === "invalid_model" ? true : prev.disabled,
    };
    await this.persistState();

    if (!PAID_JUSTIFIED.includes(failureClass)) {
      return {
        escalate: false,
        reason:
          `${failureClass} is not a justification for paid escalation on its own; ` +
          "retry with the same or another free model after the cooldown.",
        cooldownUntil,
      };
    }
    return {
      escalate: true,
      reason: `${failureClass} on ${key}; paid fallback may be justified once no free alternative remains.`,
      cooldownUntil,
    };
  }

  /* ------------------------------ recovery ----------------------------- */

  /**
   * Re-check cooled-down free models. Returns the models that recovered.
   * Called periodically by the monitor loop; afterwards the router naturally
   * prefers free models again because they are usable again.
   */
  async recover(): Promise<{ recovered: ModelRef[]; stillLimited: ModelRef[] }> {
    const now = Date.now();
    const recovered: ModelRef[] = [];
    const stillLimited: ModelRef[] = [];

    for (const [key, st] of Object.entries(this.state.models)) {
      if (st.disabled) continue;
      if (!st.cooldownUntil && !st.resetsAt) continue;
      const readyAt = Math.max(st.cooldownUntil ?? 0, st.resetsAt ?? 0);
      if (readyAt > now) {
        stillLimited.push(parseKey(key));
        continue;
      }
      st.cooldownUntil = undefined;
      st.resetsAt = undefined;
      st.failureClass = undefined;
      st.failures = 0;
      recovered.push(parseKey(key));
    }

    if (recovered.length) {
      await this.persistState();
      // Re-read provider quota so a provider-level reset is noticed too.
      try {
        this.usage = await this.client.usageSnapshots();
      } catch {
        /* keep the previous snapshot */
      }
    }
    return { recovered, stillLimited };
  }

  /** Models that are currently unusable, with the reason. */
  blockedModels(): { model: ModelRef; reason: string; until?: number }[] {
    const out: { model: ModelRef; reason: string; until?: number }[] = [];
    for (const [key, st] of Object.entries(this.state.models)) {
      if (st.disabled) {
        out.push({ model: parseKey(key), reason: "permanently disabled", until: st.cooldownUntil });
      } else if (st.cooldownUntil && st.cooldownUntil > Date.now()) {
        out.push({
          model: parseKey(key),
          reason: st.failureClass ?? "cooldown",
          until: st.cooldownUntil,
        });
      }
    }
    return out;
  }
}

function sameModel(a: ModelRef, b: ModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id;
}

function parseKey(key: string): ModelRef {
  const idx = key.indexOf("/");
  if (idx < 0) return { providerID: "unknown", id: key };
  return { providerID: key.slice(0, idx), id: key.slice(idx + 1) };
}
