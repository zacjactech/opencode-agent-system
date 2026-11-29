/**
 * Core data contracts for the OpenCode parallel execution & session swarm
 * control plane.
 *
 * Everything the control plane persists is described here. The types are the
 * contract shared by the planner, scheduler, swarm manager, model router,
 * integration manager and the reporting layer.
 */

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export type AgentId = string;

/** Provider-qualified model reference (`providerID/id`). */
export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export function modelKey(m: ModelRef): string {
  return `${m.providerID}/${m.id}`;
}

/** Task classification drives model suitability scoring and agent routing. */
export type TaskClass =
  | "explore"
  | "research"
  | "architecture"
  | "implementation"
  | "review"
  | "security"
  | "testing"
  | "design"
  | "ui"
  | "docs"
  | "devops"
  | "integration"
  | "general";

/**
 * Failure taxonomy for provider calls. Distinguishing these is what keeps a
 * transient rate limit from being escalated into paid spend.
 */
export type FailureClass =
  | "quota_exhausted"
  | "rate_limited"
  | "auth_error"
  | "network_error"
  | "invalid_model"
  | "provider_outage"
  | "context_overflow"
  | "unknown";

/* ------------------------------------------------------------------ */
/* Resources & ownership                                               */
/* ------------------------------------------------------------------ */

/** Files / paths an actor may modify. Exclusive ownership prevents clashes. */
export interface ResourceScope {
  /** Exact paths owned exclusively by this actor. */
  paths?: string[];
  /** Glob patterns owned by this actor. */
  globs?: string[];
  /** Free-form shared resources (database names, ports, CI jobs, ...). */
  shared?: string[];
}

export function scopeIsEmpty(s?: ResourceScope): boolean {
  if (!s) return true;
  return (
    (s.paths?.length ?? 0) === 0 &&
    (s.globs?.length ?? 0) === 0 &&
    (s.shared?.length ?? 0) === 0
  );
}

/* ------------------------------------------------------------------ */
/* Tasks                                                               */
/* ------------------------------------------------------------------ */

export type TaskStatus =
  | "planned"
  | "ready"
  | "running"
  | "blocked"
  | "review"
  | "completed"
  | "failed"
  | "cancelled";

export interface Evidence {
  kind: "command" | "test" | "screenshot" | "review" | "file" | "note";
  /** What produced the evidence (command line, test name, reviewer agent...). */
  source: string;
  /** Outcome summary. */
  detail: string;
  at: number;
}

export interface Blocker {
  id: string;
  taskId?: string;
  swarmId?: string;
  title: string;
  detail: string;
  /** Who must resolve it. */
  owner?: AgentId;
  /** Decision needed from the orchestrator? */
  needsDecision: boolean;
  raisedAt: number;
  resolvedAt?: number;
  resolution?: string;
}

export interface Task {
  id: string;
  description: string;
  /** Workstream this task belongs to. */
  workstreamId: string;
  /** Accountable agent (single owner — duplicate execution is prevented). */
  owner?: AgentId;
  /** Suggested specialist agent for execution. */
  agent?: AgentId;
  /** Task IDs that must complete before this one may start. */
  dependsOn: string[];
  /** Concrete inputs required (contracts, files, decisions). */
  requiredInputs: string[];
  /** Concrete outputs produced (files, endpoints, documents). */
  expectedOutputs: string[];
  acceptanceCriteria: string[];
  /** Files / resources this task may modify. */
  resources: ResourceScope;
  /** Verification commands / checks that prove the task is done. */
  verification: string[];
  status: TaskStatus;
  /** 0..100, higher means more critical. Used for critical-path tie-breaking. */
  priority: number;
  class: TaskClass;
  model?: ModelRef;
  attempts: number;
  startedAt?: number;
  completedAt?: number;
  evidence?: Evidence[];
  blockers?: Blocker[];
}

/* ------------------------------------------------------------------ */
/* Workstreams & swarms                                                */
/* ------------------------------------------------------------------ */

export type WorkstreamStatus =
  | "planned"
  | "ready"
  | "running"
  | "blocked"
  | "review"
  | "completed"
  | "failed"
  | "cancelled";

export interface Workstream {
  id: string;
  name: string;
  projectId: string;
  /** Organizational grouping only — never an execution barrier. */
  phase?: string;
  /** Accountable lead agent. */
  lead?: AgentId;
  /** Specialist agents participating in the team. */
  agents: AgentId[];
  taskIds: string[];
  /** Other workstreams this one depends on. */
  dependsOn: string[];
  /** Exclusive file/resource ownership of the workstream. */
  resources: ResourceScope;
  swarmId?: string;
  sessionId?: string;
  worktree?: string;
  branch?: string;
  model?: ModelRef;
  acceptanceCriteria: string[];
  verification?: string[];
  status: WorkstreamStatus;
}

/**
 * Periodic progress publication from a swarm. This is the coordination
 * protocol payload — persisted, never conversation-only.
 */
export interface SwarmReport {
  swarmId: string;
  sessionId?: string;
  status: WorkstreamStatus;
  completedTasks: string[];
  activeTasks: string[];
  upcomingTasks: string[];
  filesModified: string[];
  interfacesChanged: string[];
  testsExecuted: string[];
  testResults: { command: string; result: "pass" | "fail" | "skip"; detail?: string }[];
  blockers: Blocker[];
  decisionsNeeded: string[];
  remainingEstimate: string;
  at: number;
}

/** Structured handoff produced by the swarm lead when the workstream is done. */
export interface HandoffReport {
  swarmId: string;
  workstreamId: string;
  sessionId?: string;
  status: WorkstreamStatus;
  summary: string;
  completedTasks: string[];
  filesModified: string[];
  interfacesChanged: string[];
  contracts: { name: string; definition: string }[];
  testsExecuted: string[];
  testResults: { command: string; result: "pass" | "fail" | "skip"; detail?: string }[];
  evidence: Evidence[];
  blockers: Blocker[];
  deviations: string[];
  nextAction: string;
  completedAt: number;
}

/* ------------------------------------------------------------------ */
/* Model routing                                                       */
/* ------------------------------------------------------------------ */

export interface ModelCost {
  input: number;
  output: number;
  cache?: { read?: number; write?: number };
}

export interface ModelInfo {
  id: string;
  providerID: string;
  /** Model type (`chat`, `image`, ...). Only `chat` models are routable. */
  type?: string;
  name?: string;
  family?: string;
  status?: string;
  enabled?: boolean;
  cost?: ModelCost[];
  limit?: { context?: number; input?: number; output?: number };
  capabilities?: { tools?: boolean; input?: string[]; output?: string[] };
  variants?: { id: string }[];
}

export interface ModelAvailability {
  model: ModelRef;
  free: boolean;
  /** 0..100 — how well the model suits the task class. */
  suitability: number;
  /** Why this model was or was not selected. */
  reason: string;
  /** Set when the model is temporarily unusable. */
  cooldownUntil?: number;
  /** Provider-reported reset time for quota exhaustion. */
  resetsAt?: number;
  failureClass?: FailureClass;
}

export type RoutingReason =
  | "free-preferred"
  | "free-alt"
  | "free-unavailable"
  | "free-inadequate"
  | "quota-exhausted"
  | "rate-limited"
  | "provider-outage"
  | "auth-error"
  | "invalid-model"
  | "context-overflow"
  | "paid-fallback"
  | "paid-escalation"
  | "agent-preference"
  | "recovery-to-free"
  | "no-route";

export interface RoutingDecision {
  at: number;
  taskId?: string;
  swarmId?: string;
  agent?: AgentId;
  /** The discovered model to use; absent when nothing is routable. */
  selected?: ModelRef;
  /** False when no discovered model is usable — callers must not launch or switch. */
  available: boolean;
  free: boolean;
  reason: RoutingReason;
  detail: string;
  rejected: { model: ModelRef; reason: string }[];
  /** Usage limits snapshot at decision time (no credentials, percentages only). */
  usageSnapshot?: UsageSnapshot;
}

export interface UsageSnapshot {
  providerId: string;
  window: string;
  percent: number;
  limited: boolean;
  resetsAt?: number;
}

/* ------------------------------------------------------------------ */
/* Project plan                                                        */
/* ------------------------------------------------------------------ */

export interface Phase {
  id: string;
  name: string;
  /** Organizational grouping only. */
  taskIds: string[];
}

export interface ProjectPlan {
  id: string;
  name: string;
  projectId: string;
  root: string;
  createdAt: number;
  phases: Phase[];
  tasks: Task[];
  /** Free-form contracts shared across workstreams. */
  contracts: { name: string; definition: string; owner?: AgentId }[];
  /** Shared resources requiring a single explicit owner. */
  sharedResourceOwners: { resource: string; owner: AgentId; reason?: string }[];
}

/* ------------------------------------------------------------------ */
/* Runtime state                                                       */
/* ------------------------------------------------------------------ */

export interface SwarmRuntime {
  id: string;
  workstreamId: string;
  name: string;
  projectId: string;
  sessionId?: string;
  lead: AgentId;
  agents: AgentId[];
  status: WorkstreamStatus;
  createdAt: number;
  updatedAt: number;
  model?: ModelRef;
  /** True when `model` is a free-tier model. */
  free?: boolean;
  /** Last time this swarm produced observable progress. */
  lastActivityAt?: number;
  /** Model the swarm was escalated to, if any. */
  escalatedModel?: ModelRef;
  escalationReason?: string;
  worktree?: string;
  branch?: string;
  briefPath?: string;
  reports: SwarmReport[];
  blockers: Blocker[];
  handoff?: HandoffReport;
  /** Verification evidence gathered by the integration manager. */
  verified: boolean;
  closedAt?: number;
  /** Number of times this swarm was resumed after a failure. */
  resumes: number;
}

/**
 * Result of integrating one swarm.
 *
 * `validated` / `merged` mean the control plane's own checks passed: ownership
 * boundaries, overlapping modifications, interface contracts and the
 * workstream's verification commands. They are NOT an independent review —
 * the `reviewer` and `design-reviewer` gates run at orchestrator acceptance,
 * and only the orchestrator accepts the project.
 */
export interface IntegrationRecord {
  id: string;
  swarmId: string;
  workstreamId: string;
  branch?: string;
  worktree?: string;
  status: "pending" | "validated" | "merged" | "failed" | "rejected";
  interfaceFindings: string[];
  overlappingFiles: string[];
  dependencyChanges: string[];
  commandsRun: { command: string; exitCode: number; detail?: string }[];
  conflicts: string[];
  mergedAt?: number;
  detail?: string;
}

/** Exclusive execution claim on a task — prevents duplicate execution. */
export interface TaskClaim {
  taskId: string;
  agent?: string;
  swarmId?: string;
  at: number;
}

export interface RuntimeState {
  schemaVersion: 1;
  plan: ProjectPlan;
  workstreams: Workstream[];
  swarms: SwarmRuntime[];
  tasks: Record<string, Task>;
  /** Active exclusive claims, keyed by task id. */
  claims: Record<string, TaskClaim>;
  integration: IntegrationRecord[];
  blockers: Blocker[];
  routingDecisions: RoutingDecision[];
  startedAt: number;
  updatedAt: number;
  /** Monotonic counter so recovery never re-runs completed work. */
  epoch: number;
}

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

export interface SwarmConfig {
  /** Total concurrent swarm sessions across all projects. */
  maxConcurrentSessions: number;
  /** Concurrent swarm sessions within one project. */
  maxConcurrentSessionsPerProject: number;
  /** Concurrent in-flight requests per provider. */
  maxConcurrentRequestsPerProvider: number;
  /** Concurrent requests allowed to use paid (non-free) models. */
  maxConcurrentPaidRequests: number;
  /** Maximum retry attempts for a single task. */
  maxRetries: number;
  /** Idle timeout for a swarm session (ms). */
  sessionIdleTimeoutMs: number;
  /** How often the router rechecks rate-limited free models (ms). */
  modelRecoveryCheckIntervalMs: number;
  /** Cooldown applied to a model after a failure (ms). */
  modelCooldownMs: number;
  /** Directory (relative to project root) holding coordination state. */
  stateDir: string;
  /** Default agent used as swarm lead. */
  swarmLeadAgent: string;
  /** Create an isolated git worktree per code-writing workstream. */
  useWorktrees: boolean;
  /** Directory where worktrees are created. */
  worktreeRoot?: string;
  /** Poll interval for the monitor loop (ms). */
  pollIntervalMs: number;
  /** Provider id bound to `go` usage windows, when the caller discovers one. */
  usageProviderId?: string;
}

export const DEFAULT_CONFIG: SwarmConfig = {
  maxConcurrentSessions: 4,
  maxConcurrentSessionsPerProject: 3,
  maxConcurrentRequestsPerProvider: 3,
  maxConcurrentPaidRequests: 1,
  maxRetries: 2,
  sessionIdleTimeoutMs: 30 * 60_000,
  modelRecoveryCheckIntervalMs: 60_000,
  modelCooldownMs: 120_000,
  stateDir: ".opencode-swarm",
  swarmLeadAgent: "swarm-lead",
  useWorktrees: true,
  pollIntervalMs: 2_000,
};
