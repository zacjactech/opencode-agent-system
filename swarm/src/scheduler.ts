/**
 * Dependency-aware task scheduler.
 *
 * A phase is an organisational grouping, not an execution barrier: a task
 * becomes runnable the moment its own prerequisites are satisfied, even when
 * unrelated tasks in the same phase are still running.
 */

import type { Evidence, RuntimeState, SwarmConfig, Task, TaskStatus } from "./types.ts";
import { criticalPathLengths } from "./planner.ts";

export interface ReadyTask {
  task: Task;
  /** Longer = closer to the end of the critical path. */
  criticalPath: number;
  priority: number;
}

export class Scheduler {
  private state: RuntimeState;
  private config: SwarmConfig;
  private critical = new Map<string, number>();

  constructor(state: RuntimeState, config: SwarmConfig) {
    this.state = state;
    this.config = config;
    this.recompute();
  }

  get runtime(): RuntimeState {
    return this.state;
  }

  /** Recalculate readiness after any dependency or status change. */
  recompute(): void {
    const tasks = Object.values(this.state.tasks);
    this.critical = criticalPathLengths(tasks);
    for (const task of tasks) {
      if (task.status === "planned") {
        if (this.dependenciesMet(task)) task.status = "ready";
      } else if (task.status === "ready") {
        if (!this.dependenciesMet(task)) task.status = "planned";
      }
    }
  }

  dependenciesMet(task: Task): boolean {
    return task.dependsOn.every((dep) => {
      const d = this.state.tasks[dep];
      if (!d) return false;
      return d.status === "completed";
    });
  }

  /** Tasks that may start right now, most critical first. */
  readyTasks(): ReadyTask[] {
    const out: ReadyTask[] = [];
    for (const task of Object.values(this.state.tasks)) {
      if (task.status !== "ready") continue;
      if (this.state.claims[task.id]) continue;
      out.push({
        task,
        criticalPath: this.critical.get(task.id) ?? 0,
        priority: task.priority,
      });
    }
    return out.sort((a, b) => {
      if (b.criticalPath !== a.criticalPath) return b.criticalPath - a.criticalPath;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.task.id.localeCompare(b.task.id);
    });
  }

  /** Workstreams whose own tasks are all ready/blocked-free. */
  readyWorkstreams(): string[] {
    return this.state.workstreams
      .filter((ws) => {
        if (ws.status !== "planned" && ws.status !== "ready") return false;
        const tasks = ws.taskIds
          .map((id) => this.state.tasks[id])
          .filter((t): t is NonNullable<typeof t> => t !== undefined);
        if (tasks.length === 0) return false;
        return tasks.every((t) => t.status === "ready" || t.status === "completed");
      })
      .map((ws) => ws.id);
  }

  /** True when another concurrent session may be started. */
  canStartSession(projectId: string, model?: { providerID: string; free?: boolean }): { ok: boolean; reason?: string } {
    const active = this.state.swarms.filter(
      (s) => s.status === "running" || s.status === "review",
    );
    if (active.length >= this.config.maxConcurrentSessions) {
      return { ok: false, reason: `global session limit reached (${active.length}/${this.config.maxConcurrentSessions})` };
    }
    const forProject = active.filter((s) => s.projectId === projectId);
    if (forProject.length >= this.config.maxConcurrentSessionsPerProject) {
      return {
        ok: false,
        reason: `per-project session limit reached (${forProject.length}/${this.config.maxConcurrentSessionsPerProject})`,
      };
    }

    const running = this.state.swarms.filter((s) => s.status === "running");
    // Expensive (paid) model concurrency.
    const paidRunning = running.filter((s) => s.free === false).length;
    const wantPaid = model ? model.free === false : false;
    if (wantPaid && paidRunning >= this.config.maxConcurrentPaidRequests) {
      return {
        ok: false,
        reason: `paid-model concurrency limit reached (${paidRunning}/${this.config.maxConcurrentPaidRequests})`,
      };
    }

    // Per-provider concurrency, when the model is known ahead of launch.
    if (model) {
      const providerRunning = running.filter((s) => s.model?.providerID === model.providerID).length;
      if (providerRunning >= this.config.maxConcurrentRequestsPerProvider) {
        return {
          ok: false,
          reason: `provider ${model.providerID} concurrency limit reached (${providerRunning}/${this.config.maxConcurrentRequestsPerProvider})`,
        };
      }
    }
    return { ok: true };
  }

  /** Providers currently at their concurrency limit. */
  saturatedProviders(): string[] {
    const running = this.state.swarms.filter((s) => s.status === "running" && s.model);
    const out: string[] = [];
    for (const provider of new Set(running.map((s) => s.model!.providerID))) {
      const count = running.filter((s) => s.model?.providerID === provider).length;
      if (count >= this.config.maxConcurrentRequestsPerProvider) out.push(provider);
    }
    return out;
  }

  /** Count of concurrent requests currently in flight per provider. */
  providerLoad(): Map<string, number> {
    const load = new Map<string, number>();
    for (const s of this.state.swarms) {
      if (s.status !== "running") continue;
      const provider = s.model?.providerID ?? "unknown";
      load.set(provider, (load.get(provider) ?? 0) + 1);
    }
    return load;
  }

  /**
   * Claim a task for execution. Returns false when the task is already
   * claimed — duplicate execution is impossible by construction.
   *
   * Internal API: the run loop enforces uniqueness structurally (one swarm per
   * workstream, exclusive file ownership assigned by the planner, and the
   * brief forbids claiming another actor's task). Leads report task state
   * rather than claiming through this method; it exists so any future
   * task-level dispatcher gets the same guarantee for free.
   */
  claim(taskId: string, agent?: string, swarmId?: string): boolean {
    const task = this.state.tasks[taskId];
    if (!task) return false;
    if (this.state.claims[taskId]) return false;
    if (task.status !== "ready" && task.status !== "running") return false;
    this.state.claims[taskId] = { taskId, agent, swarmId, at: Date.now() };
    task.status = "running";
    task.startedAt ??= Date.now();
    task.attempts += 1;
    task.owner = agent ?? task.owner;
    return true;
  }

  releaseClaim(taskId: string): void {
    delete this.state.claims[taskId];
  }

  /** Move a task to review, attaching verification evidence. */
  submitForReview(taskId: string, evidence: Evidence[] = []): void {
    const task = this.state.tasks[taskId];
    if (!task) return;
    task.evidence = [...(task.evidence ?? []), ...evidence];
    task.status = "review";
    this.releaseClaim(taskId);
  }

  complete(taskId: string, evidence: Evidence[] = []): void {
    const task = this.state.tasks[taskId];
    if (!task) return;
    task.evidence = [...(task.evidence ?? []), ...evidence];
    task.status = "completed";
    task.completedAt = Date.now();
    this.releaseClaim(taskId);
    this.recompute();
  }

  fail(taskId: string, reason: string): void {
    const task = this.state.tasks[taskId];
    if (!task) return;
    task.status = "failed";
    task.blockers = [
      ...(task.blockers ?? []),
      {
        id: `blk_${taskId}_${Date.now()}`,
        taskId,
        title: "Task failed",
        detail: reason,
        needsDecision: false,
        raisedAt: Date.now(),
      },
    ];
    this.releaseClaim(taskId);
  }

  block(taskId: string, reason: string): void {
    const task = this.state.tasks[taskId];
    if (!task) return;
    task.status = "blocked";
    task.blockers = [
      ...(task.blockers ?? []),
      {
        id: `blk_${taskId}_${Date.now()}`,
        taskId,
        title: "Task blocked",
        detail: reason,
        needsDecision: true,
        raisedAt: Date.now(),
      },
    ];
    this.releaseClaim(taskId);
  }

  cancel(taskId: string, reason: string): void {
    const task = this.state.tasks[taskId];
    if (!task) return;
    task.status = "cancelled";
    task.blockers = [
      ...(task.blockers ?? []),
      {
        id: `blk_${taskId}_${Date.now()}`,
        taskId,
        title: "Task cancelled",
        detail: reason,
        needsDecision: false,
        raisedAt: Date.now(),
      },
    ];
    this.releaseClaim(taskId);
    this.recompute();
  }

  /** True when the task's own acceptance criteria can be evaluated. */
  acceptanceSatisfied(taskId: string): boolean {
    const task = this.state.tasks[taskId];
    if (!task) return false;
    if (task.acceptanceCriteria.length === 0) return false;
    return (task.evidence?.length ?? 0) > 0;
  }

  counts(): Record<TaskStatus, number> {
    const out: Record<TaskStatus, number> = {
      planned: 0,
      ready: 0,
      running: 0,
      blocked: 0,
      review: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const task of Object.values(this.state.tasks)) out[task.status] += 1;
    return out;
  }

  get allTasks(): Task[] {
    return Object.values(this.state.tasks);
  }
}
