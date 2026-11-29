#!/usr/bin/env -S node --experimental-strip-types
/**
 * opencode-swarm — dependency-aware parallel execution and session swarm
 * control plane for OpenCode.
 *
 * Usage:
 *   opencode-swarm doctor
 *   opencode-swarm plan <plan.json>
 *   opencode-swarm run [--plan <file>] [--dry-run]
 *   opencode-swarm status
 *   opencode-swarm report [--out <file>]
 *   opencode-swarm models
 *   opencode-swarm recover
 */

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { OpenCodeClient } from "./ocapi.ts";
import { ModelRouter } from "./router.ts";
import { SwarmStore } from "./store.ts";
import { Scheduler } from "./scheduler.ts";
import { SwarmManager, PermissionGate, DEFAULT_PERMISSION_POLICY, pathContained } from "./swarm.ts";
import { InterSessionBus, ISCPError, MESSAGE_TYPES, assertSafeIdentifier, type MessageType } from "./iscp.ts";
import { IntegrationManager, isSafeVerificationCommand } from "./integration.ts";
import { assertContainedPath } from "./permission.ts";
import { analyzePlan } from "./planner.ts";
import { renderProjectReport } from "./reporter.ts";
import { applyHandoff } from "./coordinator.ts";
import {
  DEFAULT_CONFIG,
  type Evidence,
  type HandoffReport,
  type ProjectPlan,
  type RuntimeState,
  type SwarmConfig,
  type SwarmRuntime,
  type TaskClass,
  type TaskStatus,
} from "./types.ts";
import { modelKey } from "./types.ts";

interface Args {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const [command = "help", ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token) continue;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, positional, flags };
}

async function loadConfig(flags: Args["flags"]): Promise<SwarmConfig> {
  const root = projectRoot(flags);
  const configPath = typeof flags["config"] === "string" ? (flags["config"] as string) : undefined;
  if (configPath) {
    // --config is untrusted input: never read a config file outside the
    // managed project (it controls stateDir and model routing).
    const resolved = assertContainedPath(configPath, [root], "--config");
    if (existsSync(resolved)) {
      const raw = JSON.parse(await readFile(resolved, "utf8")) as Partial<SwarmConfig>;
      return { ...DEFAULT_CONFIG, ...raw };
    }
  }
  return { ...DEFAULT_CONFIG };
}

function projectRoot(flags: Args["flags"]): string {
  const dir = typeof flags["dir"] === "string" ? (flags["dir"] as string) : process.cwd();
  return resolve(dir);
}

async function openCodeClient(args: Args, config?: SwarmConfig): Promise<OpenCodeClient> {
  const resolved = config ?? (await loadConfig(args.flags));
  return new OpenCodeClient({
    directory: projectRoot(args.flags),
    usageProviderId: resolved.usageProviderId,
  });
}

function stateDirName(config: SwarmConfig): string {
  return config.stateDir.replace(/^\.\//, "");
}

/**
 * `SwarmStore` writes a local `info/exclude` entry, but that file is not shared
 * with collaborators. A custom stateDir must be ignored by the project's own
 * `.gitignore` too, or registry credentials can be committed by accident.
 */
export function stateDirIgnoreWarning(configuredStateDir: string, gitignore?: string): string | undefined {
  const name = configuredStateDir.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!name || name === ".opencode-swarm") return undefined;
  const listed = (gitignore ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .some((line) => {
      if (!line || line.startsWith("#")) return false;
      const pattern = line.replace(/^\//, "").replace(/\/+$/, "");
      return pattern === name || pattern === `${name}/**`;
    });
  if (listed) return undefined;
  return (
    `Custom stateDir "${name}" is not listed in .gitignore. ` +
    `Add "${name}/" to the project's .gitignore: the local git info/exclude entry is not shared with collaborators ` +
    `and the state directory holds ISCP credentials and audit logs.`
  );
}

/**
 * Resolve the OpenCode project id for a directory.
 *
 * OpenCode registers a project the first time a session exists there, so a
 * brand-new directory has no id — which would silently disable worktree
 * isolation. With `register`, we create one empty session (no prompt, so no
 * model cost) to register it, then re-read the registry.
 */
async function resolveOpenCodeProjectId(
  client: OpenCodeClient,
  root: string,
  options: { register?: boolean } = {},
): Promise<string> {
  const find = async (): Promise<string | undefined> => {
    const projects = await client.listProjects();
    return projects.find((p) => resolve(p.canonical) === resolve(root))?.id;
  };

  const existing = await find();
  if (existing || !options.register) return existing ?? "";

  try {
    await client.createSession({
      title: "opencode-swarm project registration",
      location: { directory: root },
      metadata: { registeredBy: "opencode-swarm" },
    });
  } catch (err) {
    console.warn(
      `warning: could not register project at ${root}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "";
  }
  const created = await find();
  if (created) console.log(`Registered OpenCode project ${created} for ${root}`);
  return created ?? "";
}

/** Task ids that would corrupt a plain object used as a dictionary. */
const FORBIDDEN_TASK_IDS = new Set(["__proto__", "constructor", "prototype"]);

const TASK_CLASSES = new Set<TaskClass>([
  "explore", "research", "architecture", "implementation", "review", "security",
  "testing", "design", "ui", "docs", "devops", "integration", "general",
]);
const TASK_STATUSES = new Set<TaskStatus>([
  "planned", "ready", "running", "blocked", "review", "completed", "failed", "cancelled",
]);

/** A malformed plan is a caller error (CLI exit 2), not an execution failure. */
export class PlanShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanShapeError";
  }
}

type UnknownRecord = Record<string, unknown>;

function assertRecord(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new PlanShapeError(`${label} must be an object`);
  }
  return value as UnknownRecord;
}

function assertString(value: unknown, label: string, nonEmpty = false): string {
  if (typeof value !== "string" || (nonEmpty && value.length === 0)) {
    throw new PlanShapeError(`${label} must be ${nonEmpty ? "a non-empty string" : "a string"}`);
  }
  return value;
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new PlanShapeError(`${label} must be an array of strings`);
  }
  return value as string[];
}

function assertFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PlanShapeError(`${label} must be a finite number`);
  }
  return value;
}

function assertOneOf<T extends string>(value: unknown, label: string, allowed: Set<T>): T {
  if (typeof value !== "string" || !allowed.has(value as T)) {
    throw new PlanShapeError(`${label} must be one of: ${[...allowed].join(", ")}`);
  }
  return value as T;
}

/**
 * Runtime schema validation for plan files and persisted plans.
 *
 * `buildPlan` fills defaults, but the planner iterates ids, dependency arrays
 * and resource scopes immediately. Validate every structural field *before*
 * normalization so a malformed plan fails with exit 2 instead of throwing or
 * coercing values deep inside scheduling.
 */
export function assertPlanShape(
  value: unknown,
  options: { label?: string; strict?: boolean } = {},
): asserts value is ProjectPlan {
  const label = options.label ?? "plan";
  const strict = options.strict === true;
  const plan = assertRecord(value, label);

  assertString(plan["name"], `${label}.name`, true);
  if (!strict) {
    // Raw plan files may omit these; buildPlan derives them.
    for (const key of ["id", "root", "projectId"] as const) {
      if (plan[key] !== undefined) assertString(plan[key], `${label}.${key}`, true);
    }
    if (plan["createdAt"] !== undefined) assertFiniteNumber(plan["createdAt"], `${label}.createdAt`);
  } else {
    assertString(plan["id"], `${label}.id`, true);
    assertString(plan["root"], `${label}.root`, true);
    assertString(plan["projectId"], `${label}.projectId`, true);
    assertFiniteNumber(plan["createdAt"], `${label}.createdAt`);
  }

  const tasks = plan["tasks"] === undefined ? [] : plan["tasks"];
  if (!Array.isArray(tasks)) throw new PlanShapeError(`${label}.tasks must be an array`);
  tasks.forEach((rawTask, index) => {
    const taskLabel = `${label}.tasks[${index}]`;
    const task = assertRecord(rawTask, taskLabel);
    const id = assertString(task["id"], `${taskLabel}.id`, true);
    if (strict) assertString(task["description"], `${taskLabel}.description`, true);
    else if (task["description"] !== undefined) assertString(task["description"], `${taskLabel}.description`);
    if (task["workstreamId"] !== undefined) assertString(task["workstreamId"], `${taskLabel}.workstreamId`, true);
    if (task["owner"] !== undefined) assertString(task["owner"], `${taskLabel}.owner`, true);
    if (task["agent"] !== undefined) assertString(task["agent"], `${taskLabel}.agent`, true);
    if (task["class"] !== undefined) assertOneOf(task["class"], `${taskLabel}.class`, TASK_CLASSES);
    if (task["status"] !== undefined) assertOneOf(task["status"], `${taskLabel}.status`, TASK_STATUSES);
    if (task["priority"] !== undefined) assertFiniteNumber(task["priority"], `${taskLabel}.priority`);
    for (const key of ["dependsOn", "requiredInputs", "expectedOutputs", "acceptanceCriteria", "verification"] as const) {
      if (task[key] !== undefined) assertStringArray(task[key], `${taskLabel}.${key}`);
    }
    if (task["resources"] !== undefined) {
      const resources = assertRecord(task["resources"], `${taskLabel}.resources`);
      for (const key of ["paths", "globs", "shared"] as const) {
        if (resources[key] !== undefined) assertStringArray(resources[key], `${taskLabel}.resources.${key}`);
      }
    }
    if (id === "__proto__" || id === "constructor" || id === "prototype") {
      throw new PlanShapeError(`${taskLabel}.id "${id}" is reserved`);
    }
  });

  if (plan["phases"] !== undefined) {
    const phases = plan["phases"];
    if (!Array.isArray(phases)) throw new PlanShapeError(`${label}.phases must be an array`);
    phases.forEach((rawPhase, index) => {
      const phaseLabel = `${label}.phases[${index}]`;
      const phase = assertRecord(rawPhase, phaseLabel);
      assertString(phase["id"], `${phaseLabel}.id`, true);
      assertString(phase["name"], `${phaseLabel}.name`, true);
      assertStringArray(phase["taskIds"], `${phaseLabel}.taskIds`);
    });
  } else if (strict) {
    throw new PlanShapeError(`${label}.phases must be an array`);
  }

  if (plan["contracts"] !== undefined) {
    const contracts = plan["contracts"];
    if (!Array.isArray(contracts)) throw new PlanShapeError(`${label}.contracts must be an array`);
    contracts.forEach((rawContract, index) => {
      const contractLabel = `${label}.contracts[${index}]`;
      const contract = assertRecord(rawContract, contractLabel);
      assertString(contract["name"], `${contractLabel}.name`, true);
      assertString(contract["definition"], `${contractLabel}.definition`);
      if (contract["owner"] !== undefined) assertString(contract["owner"], `${contractLabel}.owner`, true);
    });
  } else if (strict) {
    throw new PlanShapeError(`${label}.contracts must be an array`);
  }

  if (plan["sharedResourceOwners"] !== undefined) {
    const owners = plan["sharedResourceOwners"];
    if (!Array.isArray(owners)) throw new PlanShapeError(`${label}.sharedResourceOwners must be an array`);
    owners.forEach((rawOwner, index) => {
      const ownerLabel = `${label}.sharedResourceOwners[${index}]`;
      const owner = assertRecord(rawOwner, ownerLabel);
      assertString(owner["resource"], `${ownerLabel}.resource`, true);
      assertString(owner["owner"], `${ownerLabel}.owner`, true);
      if (owner["reason"] !== undefined) assertString(owner["reason"], `${ownerLabel}.reason`);
    });
  } else if (strict) {
    throw new PlanShapeError(`${label}.sharedResourceOwners must be an array`);
  }
}

/** Parse the run time budget at the CLI boundary: positive integer minutes only. */
export function parseMaxMinutes(value: string | boolean | undefined, fallback = 240): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new PlanShapeError("--max-minutes must be a positive integer number of minutes");
  }
  const minutes = Number(value);
  if (!Number.isSafeInteger(minutes) || minutes <= 0) {
    throw new PlanShapeError("--max-minutes must be a positive integer number of minutes");
  }
  return minutes;
}

/**
 * CLI staging policy: a collected handoff puts a task in `review` until the
 * branch is actually merged. Exported so the integration tests use the real
 * adapter instead of a drifting local copy.
 */
export function stageHandoffForIntegration(
  state: Pick<RuntimeState, "workstreams" | "tasks">,
  scheduler: Pick<Scheduler, "submitForReview" | "fail" | "block">,
  swarm: Pick<SwarmRuntime, "id" | "workstreamId" | "reports">,
  handoff: HandoffReport,
): { completed: string[]; failed: string[] } {
  return applyHandoff(
    state,
    {
      complete: (taskId: string, evidence?: Evidence[]) => scheduler.submitForReview(taskId, evidence),
      fail: (taskId: string, reason: string) => scheduler.fail(taskId, reason),
      block: (taskId: string, reason: string) => scheduler.block(taskId, reason),
    },
    swarm,
    handoff,
  );
}

export async function buildPlan(file: string, root: string, projectId: string): Promise<ProjectPlan> {
  const planFile = assertContainedPath(file, [root], "plan file");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(planFile, "utf8"));
  } catch (err) {
    throw new PlanShapeError(`Plan file ${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  assertPlanShape(raw, { label: `Plan file ${file}` });
  if (!(raw as Partial<ProjectPlan>).name) throw new PlanShapeError(`Plan file ${file} has no "name" field.`);
  const seen = new Set<string>();
  const tasks = (raw.tasks ?? []).map((t) => {
    if (!t.id) throw new PlanShapeError(`Plan file ${file} contains a task with no id.`);
    if (FORBIDDEN_TASK_IDS.has(t.id)) {
      throw new PlanShapeError(`Plan file ${file} uses the reserved task id "${t.id}".`);
    }
    if (seen.has(t.id)) throw new PlanShapeError(`Plan file ${file} contains the duplicate task id "${t.id}".`);
    seen.add(t.id);

    // Verification commands are executable input from a plan file. Accept only
    // simple, non-compound commands; the integration manager re-checks them
    // against the permission policy before running them.
    const verification: unknown = t.verification ?? [];
    if (
      !Array.isArray(verification) ||
      verification.some((command) => typeof command !== "string" || !isSafeVerificationCommand(command))
    ) {
      throw new PlanShapeError(`Plan file ${file} task "${t.id}" contains an unsafe verification command.`);
    }

    return {
      ...t,
      dependsOn: t.dependsOn ?? [],
      requiredInputs: t.requiredInputs ?? [],
      expectedOutputs: t.expectedOutputs ?? [],
      acceptanceCriteria: t.acceptanceCriteria ?? [],
      resources: t.resources ?? {},
      verification: verification as string[],
      priority: t.priority ?? 50,
      class: t.class ?? "general",
      // Fresh state always starts unstarted: a plan cannot pre-mark work done.
      status: "planned" as const,
      attempts: 0,
    };
  });
  const planRoot = raw.root ? resolve(root, raw.root) : root;
  if (!pathContained(planRoot, root)) {
    throw new PlanShapeError(`Plan file ${file} has a root outside the project directory (${planRoot}).`);
  }
  return {
    id: raw.id ?? `prj_${Date.now().toString(36)}`,
    name: raw.name,
    projectId,
    root: planRoot,
    createdAt: raw.createdAt ?? Date.now(),
    phases: raw.phases ?? [],
    tasks,
    contracts: raw.contracts ?? [],
    sharedResourceOwners: raw.sharedResourceOwners ?? [],
  };
}

/** Reasons a finished run must be reported as failed rather than successful. */
export function runFailureReasons(state: RuntimeState): string[] {
  const reasons: string[] = [];
  const failedTasks = Object.values(state.tasks).filter((t) => t.status === "failed");
  if (failedTasks.length) {
    reasons.push(`Failed tasks: ${failedTasks.map((t) => t.id).join(", ")}`);
  }
  const failedSwarms = state.swarms.filter((s) => s.status === "failed" || s.status === "blocked");
  if (failedSwarms.length) {
    reasons.push(`Failed swarms: ${failedSwarms.map((s) => s.id).join(", ")}`);
  }
  const blockedTasks = Object.values(state.tasks).filter((t) => t.status === "blocked");
  if (blockedTasks.length) {
    reasons.push(`Blocked tasks: ${blockedTasks.map((t) => t.id).join(", ")}`);
  }
  const outstanding = Object.values(state.tasks).filter(
    (t) => t.status !== "completed" && t.status !== "cancelled" && t.status !== "failed",
  );
  if (outstanding.length) {
    reasons.push(
      `Incomplete: ${outstanding.length} task(s) not finished (${outstanding.map((t) => `${t.id}:${t.status}`).join(", ")}).`,
    );
  }
  return reasons;
}

function initialState(plan: ProjectPlan): RuntimeState {
  // A null-prototype dictionary: a crafted task id can never pollute Object.
  const tasks: RuntimeState["tasks"] = Object.create(null) as RuntimeState["tasks"];
  for (const t of plan.tasks) tasks[t.id] = { ...t };
  return {
    schemaVersion: 1,
    plan,
    workstreams: [],
    swarms: [],
    tasks,
    claims: Object.create(null) as RuntimeState["claims"],
    integration: [],
    blockers: [],
    routingDecisions: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
    epoch: 1,
  };
}

/* ------------------------------------------------------------------ */
/* Commands                                                            */
/* ------------------------------------------------------------------ */

async function cmdDoctor(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const gitignore = await readFile(join(root, ".gitignore"), "utf8").catch(() => undefined);
  const stateDirWarning = stateDirIgnoreWarning(config.stateDir, gitignore);
  if (stateDirWarning) {
    console.warn(`\n⚠ ${stateDirWarning}`);
  }
  const client = await openCodeClient(args);
  await client.connect();
  const info = await client.info();
  console.log(`OpenCode server: ${info.version} (pid ${info.pid})`);
  console.log(`URL: ${client.url}`);

  const agents = await client.listAgents();
  console.log(`Agents discovered: ${agents.length}`);
  const lead = agents.find((a) => a.name === config.swarmLeadAgent);
  if (!lead) {
    console.log(`\n⚠ Swarm lead agent "${config.swarmLeadAgent}" is not registered.`);
    console.log("  Install it into ~/.config/opencode/agents/swarm-lead.md before running swarms.");
    return 1;
  }
  console.log(`Swarm lead agent: ${lead.name} (${lead.mode ?? "unknown mode"})`);

  const projectId = await resolveOpenCodeProjectId(client, root);
  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  const router = new ModelRouter(client, store.stateDir);
  await router.load();
  const free = router.models.filter(
    (m) => (m.cost ?? []).every((c) => (c.input ?? 0) === 0 && (c.output ?? 0) === 0),
  );
  console.log(`Models in catalogue: ${router.models.length} (${free.length} free)`);
  const limits = router.usageLimits;
  for (const u of limits) {
    console.log(
      `Usage ${u.providerId}/${u.window}: ${u.percent}% used${u.limited ? " (LIMITED)" : ""}` +
        (u.resetsAt ? `, resets ${new Date(u.resetsAt).toISOString()}` : ""),
    );
  }
  const blocked = router.blockedModels();
  if (blocked.length) {
    console.log("Blocked models:");
    for (const b of blocked) console.log(`  - ${modelKey(b.model)}: ${b.reason}${b.until ? ` until ${new Date(b.until).toISOString()}` : ""}`);
  }
  return 0;
}

async function cmdPlan(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const file = args.positional[0];
  if (!file) {
    console.error("Usage: opencode-swarm plan <plan.json>");
    return 2;
  }
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root, { register: true });
  let plan;
  try {
    plan = await buildPlan(file, root, projectId);
  } catch (err) {
    if (err instanceof PlanShapeError) {
      console.error(err.message);
      return 2;
    }
    throw err;
  }
  const analysis = analyzePlan(plan);

  console.log(`Plan: ${plan.name}`);
  console.log(`Tasks: ${plan.tasks.length}`);
  console.log(`Workstreams derived: ${analysis.workstreams.length}`);
  for (const ws of analysis.workstreams) {
    console.log(`  - ${ws.id}: ${ws.name} (${ws.taskIds.length} tasks, lead ${ws.lead ?? "unassigned"})`);
  }
  if (analysis.cycles.length) {
    console.log(`\n✗ Dependency cycles detected (${analysis.cycles.length}):`);
    for (const c of analysis.cycles) console.log(`  ${c.join(" -> ")}`);
    return 1;
  }
  if (analysis.missingDependencies.length) {
    console.log(`\n✗ Missing dependencies: ${analysis.missingDependencies.join(", ")}`);
    return 1;
  }
  if (analysis.conflicts.length) {
    console.log(`\n⚠ Resource conflicts (${analysis.conflicts.length}):`);
    for (const c of analysis.conflicts) {
      console.log(`  - ${c.resource}: ${c.workstreamIds.join(", ")} → owner ${c.ownerWorkstreamId}`);
    }
  }

  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  await store.savePlan(plan);
  const state = initialState(plan);
  state.workstreams = analysis.workstreams;
  const router = new ModelRouter(client, store.stateDir);
  await router.load();
  const manager = new SwarmManager({ client, router, store, config, opencodeProjectId: projectId });
  state.swarms = manager.planSwarms(state, analysis);
  await store.saveState(state);
  console.log(`\nState written to ${store.stateDir}`);
  return 0;
}


async function cmdRun(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root, { register: true });

  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  let state = await store.loadState();
  if (!state) {
    const file = typeof args.flags["plan"] === "string" ? (args.flags["plan"] as string) : args.positional[0];
    if (!file) {
      console.error("No saved state found. Run `opencode-swarm plan <plan.json>` first.");
      return 2;
    }
    try {
      const plan = await buildPlan(file, root, projectId);
      state = initialState(plan);
      await store.savePlan(plan);
    } catch (err) {
      if (err instanceof PlanShapeError) {
        console.error(err.message);
        return 2;
      }
      throw err;
    }
  } else {
    try {
      assertPlanShape(state.plan, { label: "saved plan", strict: true });
    } catch (err) {
      if (err instanceof PlanShapeError) {
        console.error(err.message);
        return 2;
      }
      throw err;
    }
  }

  const router = new ModelRouter(client, store.stateDir);
  await router.load();

  const analysis = analyzePlan(state.plan);
  // The run path must apply the same plan validation as `plan`: a cycle or a
  // missing dependency would otherwise execute out of order, unattended.
  if (analysis.cycles.length > 0) {
    console.error(`Plan has dependency cycles:`);
    for (const cycle of analysis.cycles) console.error(`  ${cycle.join(" -> ")}`);
    return 2;
  }
  if (analysis.missingDependencies.length > 0) {
    console.error(`Plan has missing dependencies: ${analysis.missingDependencies.join(", ")}`);
    return 2;
  }
  state.workstreams = analysis.workstreams;

  // Direct inter-session communication: sessions register with the bus so they
  // can message each other without the manager relaying anything.
  const bus = new InterSessionBus(client, store.stateDir, state.plan.projectId || projectId || "default");
  await bus.load();

  const manager = new SwarmManager({ client, router, store, config, opencodeProjectId: projectId, bus });
  if (state.swarms.length === 0) {
    state.swarms = manager.planSwarms(state, analysis);
  }
  await store.saveState(state);

  const scheduler = new Scheduler(state, config);
  const integration = new IntegrationManager({ client, store, config });
  // Unattended sessions must never stall on a permission prompt: the gate
  // answers them from an explicit policy, for managed sessions only, across
  // the project root and every swarm worktree.
  const permissionGate = new PermissionGate(client, store, {
    policy: DEFAULT_PERMISSION_POLICY,
    directories: () => [
      state.plan.root,
      ...state.swarms.map((s) => s.worktree).filter((w): w is string => !!w),
    ],
    managedSessions: () => new Set(state.swarms.map((s) => s.sessionId).filter((s): s is string => !!s)),
  });
  const dryRun = args.flags["dry-run"] === true;

  console.log(`Executing ${state.plan.name} — ${state.plan.tasks.length} tasks across ${state.workstreams.length} workstreams.`);

  if (dryRun) {
    scheduler.recompute();
    const ready = scheduler.readyTasks();
    const gate = scheduler.canStartSession(state.plan.projectId);
    console.log(`Dry run — nothing will be started.`);
    console.log(`Ready tasks (${ready.length}): ${ready.map((r) => r.task.id).join(", ") || "none"}`);
    console.log(`Concurrency gate: ${gate.ok ? "open" : `closed — ${gate.reason}`}`);
    for (const ws of state.workstreams) {
      const swarm = state.swarms.find((s) => s.workstreamId === ws.id);
      const tasks = ws.taskIds
        .map((id) => state.tasks[id])
        .filter((t): t is NonNullable<typeof t> => t !== undefined);
      const runnable = tasks.filter((t) => t.status === "ready" || t.status === "completed");
      const verdict =
        ws.status !== "planned" && ws.status !== "ready"
          ? `skipped (${ws.status})`
          : runnable.length === 0
            ? "blocked on dependencies"
            : `would start swarm ${swarm?.id ?? "unplanned"} for ${ws.name}`;
      console.log(`  - ${ws.id}: ${verdict}`);
    }
    return 0;
  }

  let maxMinutes: number;
  try {
    maxMinutes = parseMaxMinutes(args.flags["max-minutes"]);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error("Usage: opencode-swarm run [--max-minutes <positive-integer>]");
    return 2;
  }
  const deadline = Date.now() + (maxMinutes * 60_000);
  let lastRecovery = 0;

  while (Date.now() < deadline) {
    scheduler.recompute();

    // 1. Launch eligible workstreams.
    for (const ws of state.workstreams) {
      if (ws.status !== "planned" && ws.status !== "ready") continue;
      const swarm = state.swarms.find((s) => s.workstreamId === ws.id);
      if (!swarm || swarm.status !== "planned") continue;

      const gate = scheduler.canStartSession(state.plan.projectId);
      if (!gate.ok) break;

      const tasks = ws.taskIds
        .map((id) => state.tasks[id])
        .filter((t): t is NonNullable<typeof t> => t !== undefined);
      const ready = tasks.filter((t) => t.status === "ready" || t.status === "completed");
      if (ready.length === 0) continue; // dependencies not satisfied yet

      const { decision } = await manager.startSwarm(state, ws, swarm);
      if (swarm.sessionId && decision.selected) {
        console.log(
          `Started swarm ${swarm.id} (${ws.name}) session=${swarm.sessionId} model=${modelKey(decision.selected)} ` +
            `(${decision.free ? "free" : "paid"}, ${decision.reason})`,
        );
      } else {
        console.log(`Swarm ${swarm.id} (${ws.name}) not started: ${decision.detail}`);
      }
      await store.saveState(state);
    }

    // 2. Answer pending permission requests, flush inter-session messages, then
    //    monitor running swarms. Flushing is a transport concern: any running
    //    process can deliver, so no session depends on the manager to talk.
    await permissionGate.poll();
    const flushed = await bus.flush();
    if (flushed.delivered > 0) {
      console.log(`ISCP: delivered ${flushed.delivered} message(s), ${flushed.failed} failed`);
    }
    await manager.monitor(state);

    // 3. Collect handoffs and hand work to the integration manager.
    for (const swarm of state.swarms) {
      if (swarm.status !== "running" && swarm.status !== "review") continue;
      if (swarm.handoff) continue;
      const handoff = await manager.collectHandoff(swarm);
      if (handoff) {
        swarm.handoff = handoff;
        swarm.status = "review";
        const ws = state.workstreams.find((w) => w.id === swarm.workstreamId);
        if (ws) ws.status = "review";
        await store.writeSwarmHandoff(swarm.id, handoff);

        // Keep tasks in `review` until the branch is actually merged.
        const applied = stageHandoffForIntegration(state, scheduler, swarm, handoff);
        if (applied.completed.length) {
          console.log(`Swarm ${swarm.id}: awaiting integration for ${applied.completed.join(", ")}`);
        }
        if (applied.failed.length) {
          console.log(`Swarm ${swarm.id}: NOT completed ${applied.failed.join(", ")} — see blockers`);
        }
        console.log(`Swarm ${swarm.id} published handoff — submitting for integration.`);
      }
    }

    // 4. Integrate verified deliverables.
    if (state.swarms.some((s) => s.status === "review" && s.handoff)) {
      const records = await integration.integrateAll(state);
      for (const r of records) {
        console.log(`Integration ${r.swarmId}: ${r.status}${r.detail ? ` — ${r.detail}` : ""}`);
        if (r.status !== "merged") continue;
        const swarm = state.swarms.find((s) => s.id === r.swarmId);
        if (swarm) {
          swarm.status = "completed";
          swarm.verified = true;
          swarm.closedAt = Date.now();
        }
        const ws = state.workstreams.find((w) => w.id === r.workstreamId);
        if (ws) {
          // Tasks stay in `review` until the branch is actually integrated.
          for (const taskId of ws.taskIds) {
            if (state.tasks[taskId]?.status === "review") scheduler.complete(taskId);
          }
          const allTasksSucceeded = ws.taskIds.every((id) => {
            const status = state.tasks[id]?.status;
            return status === "completed" || status === "cancelled";
          });
          const allSwarmsClosed = state.swarms
            .filter((s) => s.workstreamId === ws.id)
            .every((s) => s.status === "completed" || s.status === "cancelled");
          // A workstream is complete only when every one of its tasks reached
          // a terminal success state and no sibling swarm is still open.
          if (allTasksSucceeded && allSwarmsClosed) ws.status = "completed";
        }
      }
      await store.saveState(state);
    }

    // 5. Free-model recovery.
    if (Date.now() - lastRecovery > config.modelRecoveryCheckIntervalMs) {
      lastRecovery = Date.now();
      const { recovered } = await router.recover();
      if (recovered.length) {
        console.log(`Recovered free model(s): ${recovered.map((m) => modelKey(m)).join(", ")}`);
        await router.refresh();
      }
    }

    // 6. Completion check. A failed integration is terminal: do not keep
    // polling forever, and do not report a green finish over failed work.
    const noActive = state.swarms.every(
      (s) => s.status !== "running" && s.status !== "review" && s.status !== "planned" && s.status !== "ready",
    );
    const reasonsNow = runFailureReasons(state);
    if (noActive && reasonsNow.length > 0) {
      // Blocked handoffs, failed integrations and outstanding tasks must not
      // spin until the full time budget expires.
      console.log("Execution finished with failures or unfinished work.");
      break;
    }
    const allDone = Object.values(state.tasks).every(
      (t) => t.status === "completed" || t.status === "cancelled" || t.status === "failed",
    );
    if (allDone && noActive) {
      console.log("Execution finished.");
      break;
    }

    await store.saveState(state);
    await sleep(config.pollIntervalMs);
  }

  state.epoch += 1;
  await store.saveState(state);

  const report = renderProjectReport(state);
  const reportPath = `${store.stateDir}/project-execution-report.md`;
  await writeFile(reportPath, report, "utf8");
  console.log(`\nReport written to ${reportPath}`);

  const counts = scheduler.counts();
  console.log(
    `Tasks: completed=${counts.completed} failed=${counts.failed} blocked=${counts.blocked} ` +
      `running=${counts.running} ready=${counts.ready} planned=${counts.planned}`,
  );

  // Exit honestly: failed work, failed integrations, or work left outstanding
  // at the deadline are never a successful run.
  const reasons = runFailureReasons(state);
  if (reasons.length > 0) {
    for (const reason of reasons) console.log(reason);
    if (reasons.some((reason) => reason.startsWith("Incomplete"))) {
      console.log(`Resume with: opencode-swarm run --plan <plan.json> (state persists in ${store.stateDir})`);
    }
    return 1;
  }
  return 0;
}

async function cmdStatus(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root);
  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  const state = await store.loadState();
  if (!state) {
    console.log("No swarm state found.");
    return 1;
  }
  const scheduler = new Scheduler(state, config);
  const counts = scheduler.counts();
  console.log(`Project: ${state.plan.name}`);
  console.log(`Tasks: ${JSON.stringify(counts)}`);
  console.log(`Swarms: ${state.swarms.length}`);
  for (const s of state.swarms) {
    console.log(
      `  - ${s.id} ${s.name}: ${s.status} session=${s.sessionId ?? "—"} model=${s.model ? modelKey(s.model) : "—"} ` +
        `reports=${s.reports.length} verified=${s.verified}`,
    );
  }
  return 0;
}

async function cmdReport(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root);
  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  const state = await store.loadState();
  if (!state) {
    console.error("No swarm state found.");
    return 1;
  }
  const report = renderProjectReport(state);
  const requestedOut = typeof args.flags["out"] === "string" ? (args.flags["out"] as string) : undefined;
  const out = requestedOut
    ? assertContainedPath(requestedOut, [root], "--out")
    : join(store.stateDir, "project-execution-report.md");
  await writeFile(out, report, "utf8");
  console.log(`Report written to ${out}`);
  return 0;
}

async function cmdModels(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root);
  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  const router = new ModelRouter(client, store.stateDir);
  await router.load();
  const availability = router.availability("implementation");
  console.log("Routing table (class: implementation):\n");
  console.log("| Model | Tier | Suitability | State |");
  console.log("|---|---|---|---|");
  for (const a of availability) {
    const state = a.cooldownUntil && a.cooldownUntil > Date.now() ? a.reason : "available";
    console.log(`| ${modelKey(a.model)} | ${a.free ? "free" : "paid"} | ${a.suitability} | ${state} |`);
  }
  return 0;
}

async function cmdRecover(args: Args): Promise<number> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root);
  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  const state = await store.loadState();
  if (!state) {
    console.error("No swarm state found.");
    return 1;
  }
  const router = new ModelRouter(client, store.stateDir);
  await router.load();
  const { recovered, stillLimited } = await router.recover();
  console.log(`Recovered: ${recovered.length ? recovered.map((m) => modelKey(m)).join(", ") : "none"}`);
  console.log(`Still limited: ${stillLimited.length ? stillLimited.map((m) => modelKey(m)).join(", ") : "none"}`);
  let resumed = 0;
  for (const swarm of state.swarms) {
    if (swarm.status === "running" && swarm.sessionId) {
      resumed++;
      console.log(`Swarm ${swarm.id} session ${swarm.sessionId} is still active — resume it with: opencode-swarm run`);
    }
  }
  console.log(`Active swarms: ${resumed}`);
  return 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}


/* ------------------------------------------------------------------ */
/* ISCP — inter-session communication                                  */
/* ------------------------------------------------------------------ */

async function iscpBus(args: Args): Promise<{ bus: InterSessionBus; client: OpenCodeClient; projectId: string; root: string }> {
  const config = await loadConfig(args.flags);
  const root = projectRoot(args.flags);
  const client = await openCodeClient(args);
  await client.connect();
  const projectId = await resolveOpenCodeProjectId(client, root);
  const store = new SwarmStore(root, stateDirName(config), projectId || "default");
  const state = await store.loadState();
  const bus = new InterSessionBus(client, store.stateDir, state?.plan.projectId ?? projectId ?? "default");
  await bus.load();
  return { bus, client, projectId, root };
}

/** Registration must name a real session from this project and directory. */
export function assertRegisterableSession(
  info: { id?: string; projectID?: string; location?: { directory?: string } },
  projectId: string,
  root: string,
): void {
  if (!info.id) throw new Error("session does not exist");
  if (projectId && info.projectID && info.projectID !== projectId) {
    throw new Error(`session belongs to a different project (${info.projectID})`);
  }
  if (info.location?.directory && resolve(info.location.directory) !== resolve(root)) {
    throw new Error(`session is not in this project directory (${info.location.directory})`);
  }
}

function flagString(args: Args, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === "string" ? value : undefined;
}

async function cmdIscp(args: Args): Promise<number> {
  const sub = args.positional[0] ?? "health";
  const { bus, client, projectId, root } = await iscpBus(args);

  const requireFlag = (name: string): string => {
    const value = flagString(args, name);
    if (!value) {
      console.error(`--${name} is required`);
      process.exit(2);
    }
    return value;
  };

  /** Structural ISCP fields are persisted and rendered: constrain them. */
  const requireIdentifier = (name: string): string => {
    const value = requireFlag(name);
    try {
      return assertSafeIdentifier(value, `--${name}`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  };

  const optionalIdentifier = (name: string): string | undefined => {
    const value = flagString(args, name);
    if (value === undefined) return undefined;
    try {
      return assertSafeIdentifier(value, `--${name}`);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  };

  switch (sub) {
    case "register": {
      const sessionId = requireIdentifier("session");
      let info;
      try {
        info = await client.getSession(sessionId);
        assertRegisterableSession(info, projectId, root);
      } catch (err) {
        console.error(`cannot register ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      const reRegistering = bus.sessions().some((s) => s.sessionId === sessionId);
      const registrationSecret = reRegistering ? requireIdentifier("registration-secret") : undefined;
      const record = await bus.register(
        {
          sessionId,
          swarmId: optionalIdentifier("swarm"),
          agent: optionalIdentifier("agent"),
          workstreamId: optionalIdentifier("workstream"),
        },
        { registrationSecret },
      );
      console.log(`registered ${record.sessionId} (swarm ${record.swarmId ?? "—"}, status ${record.status})`);
      // Credentials are printed only when they are first issued or rotated;
      // an existing token is never reprinted.
      if (record.authToken) console.log(`send token: ${record.authToken}`);
      if (record.registrationSecret) console.log(`registration secret: ${record.registrationSecret}`);
      return 0;
    }
    case "discover": {
      const found = bus.discover({
        swarmId: flagString(args, "swarm"),
        agent: flagString(args, "agent"),
      });
      if (!found.length) {
        console.log("no registered sessions");
        return 0;
      }
      console.log("| Session | Swarm | Workstream | Agent | Status | Last seen |");
      console.log("|---|---|---|---|---|---|");
      for (const s of found) {
        console.log(
          `| \`${s.sessionId}\` | ${s.swarmId ?? "—"} | ${s.workstreamId ?? "—"} | ${s.agent ?? "—"} | ` +
            `${s.status} | ${s.lastSeenAt ? new Date(s.lastSeenAt).toISOString() : "—"} |`,
        );
      }
      return 0;
    }
    case "send": {
      const type = (flagString(args, "type") ?? "INFORMATION").toUpperCase() as MessageType;
      if (!MESSAGE_TYPES.includes(type)) {
        console.error(`unknown message type "${type}". Valid: ${MESSAGE_TYPES.join(", ")}`);
        return 2;
      }
      const to = requireFlag("to")
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
      for (const id of to) {
        try {
          assertSafeIdentifier(id, "--to");
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(2);
        }
      }
      const message = await bus.send({
        from: requireIdentifier("from"),
        authToken: requireFlag("token"),
        to,
        type,
        subject: requireFlag("subject"),
        body: flagString(args, "body") ?? "",
        conversationId: optionalIdentifier("conversation"),
        correlationId: optionalIdentifier("correlation"),
        priority: flagString(args, "priority") ? Number(flagString(args, "priority")) : undefined,
        taskId: optionalIdentifier("task"),
        sourceSwarmId: optionalIdentifier("swarm"),
      });
      console.log(
        `sent ${message.messageId} (${type}) to ${message.destinationSessionIds.join(", ")} — ` +
          `state: ${message.delivery.state}, attempts: ${message.delivery.attempts}`,
      );
      if (message.delivery.state === "queued" && message.delivery.error) {
        console.log(`  delivery pending: ${message.delivery.error}`);
      }
      return message.delivery.state === "failed" ? 1 : 0;
    }
    case "inbox": {
      const session = requireIdentifier("session");
      const messages = bus.inbox(session);
      if (!messages.length) {
        console.log(`inbox for ${session} is empty`);
        return 0;
      }
      for (const m of messages) {
        console.log(
          `- [${m.delivery.state}] \`${m.messageId}\` ${m.type} from ${m.sourceSessionId} ` +
            `seq=${m.seq} conv=${m.conversationId}${m.correlationId ? ` reply-to=${m.correlationId}` : ""}`,
        );
        console.log(`    ${m.content.subject}`);
      }
      return 0;
    }
    case "pending": {
      const messages = bus.pending(requireIdentifier("session"));
      console.log(`${messages.length} message(s) awaiting action`);
      for (const m of messages) console.log(`- \`${m.messageId}\` ${m.type}: ${m.content.subject}`);
      return 0;
    }
    case "conversations": {
      const list = bus.conversations();
      if (!list.length) {
        console.log("no conversations");
        return 0;
      }
      console.log("| Conversation | Messages | Participants | Last activity |");
      console.log("|---|---|---|---|");
      for (const c of list) {
        console.log(
          `| \`${c.conversationId}\` | ${c.messages} | ${c.participants.join(", ")} | ` +
            `${new Date(c.lastActivityAt).toISOString()} |`,
        );
      }
      return 0;
    }
    case "ack": {
      const message = await bus.acknowledge(requireIdentifier("message"), requireIdentifier("by"), {
        authToken: requireFlag("token"),
      });
      console.log(`acknowledged ${message.messageId} → ${message.delivery.state}`);
      return 0;
    }
    case "flush": {
      const result = await bus.flush();
      console.log(`flushed: ${result.delivered} delivered, ${result.failed} failed, ${result.skipped} skipped`);
      return result.failed > 0 ? 1 : 0;
    }
    case "health": {
      const health = await bus.health();
      console.log(`Registered sessions: ${health.registered}`);
      console.log(
        `Messages: queued=${health.queued} delivered=${health.delivered} acknowledged=${health.acknowledged} ` +
          `responded=${health.responded} failed=${health.failed} expired=${health.expired}`,
      );
      if (health.unreachable.length) console.log(`Unreachable: ${health.unreachable.join(", ")}`);
      if (health.stalled.length) {
        console.log(`\nStalled requests (${health.stalled.length}):`);
        for (const s of health.stalled) {
          console.log(
            `  - \`${s.messageId}\` ${s.conversationId}: ${s.from} → ${s.to.join(", ")} ` +
              `unanswered for ${Math.round(s.ageMs / 60_000)}m`,
          );
        }
      }
      if (health.deadlocked.length) {
        console.log(`\nConversations with repeated unanswered requests (${health.deadlocked.length}):`);
        for (const d of health.deadlocked) {
          console.log(`  - ${d.conversationId}: ${d.messages} open requests, last activity ${new Date(d.lastActivityAt).toISOString()}`);
        }
      }
      if (!health.stalled.length && !health.deadlocked.length) console.log("No stalled or deadlocked conversations.");
      return health.stalled.length > 0 ? 1 : 0;
    }
    default:
      console.error(`unknown iscp subcommand "${sub}". Valid: register, discover, send, inbox, pending, conversations, ack, flush, health`);
      return 2;
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case "doctor":
      return cmdDoctor(args);
    case "plan":
      return cmdPlan(args);
    case "run":
      return cmdRun(args);
    case "status":
      return cmdStatus(args);
    case "report":
      return cmdReport(args);
    case "models":
      return cmdModels(args);
    case "recover":
      return cmdRecover(args);
    case "iscp":
      return cmdIscp(args);
    default:
      console.log(
        [
          "opencode-swarm — dependency-aware parallel execution & session swarm control plane",
          "",
          "Commands:",
          "  doctor            verify the OpenCode server, agents, models and quotas",
          "  plan <file>       analyse a project plan and derive workstreams",
          "  run               execute the plan with concurrent swarm sessions",
          "  status            show the current execution state",
          "  report            write the project execution report",
          "  models            show the live model routing table",
          "  recover           re-check rate-limited models and resumable swarms",
          "  iscp <sub>        inter-session communication:",
          "      register    --session <id> [--swarm <id>] [--agent <name>] [--workstream <id>]",
          "                  (re-registration also requires --registration-secret <secret>)",
          "      discover    [--swarm <id>] [--agent <name>]",
          "      send        --from <id> --token <registration-token> --to <id[,id]> --type <TYPE> --subject <s> [--body <b>]",
          "                  [--conversation <id>] [--correlation <id>] [--priority <0-9>] [--task <id>]",
          "      inbox       --session <id>       pending  --session <id>",
          "      conversations                    ack      --message <id> --by <session> --token <token>",
          "      flush                             health",
          "",
          "Flags:",
          "  --dir <path>       project root (default: cwd)",
          "  --config <file>    JSON configuration overlay",
          "  --plan <file>      plan file for `run`",
          "  --dry-run          show what would be started, start nothing",
          "  --max-minutes <n>  execution time budget (default 240)",
        ].join("\n"),
      );
      return 0;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      const debug = process.env["DEBUG"] === "1" || process.argv.includes("--debug");
      const detail = err instanceof Error ? (debug ? (err.stack ?? err.message) : err.message) : String(err);
      console.error(detail);
      process.exit(1);
    });
}
