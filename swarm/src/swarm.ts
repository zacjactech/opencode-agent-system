/**
 * Session swarm manager.
 *
 * Creates one native OpenCode session per workstream, hands each session an
 * execution brief, monitors progress, detects blockers and dependency
 * changes, coordinates handoffs, escalates unresolved issues, and closes a
 * swarm only after verification.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";

import type {
  Blocker,
  Evidence,
  HandoffReport,
  ModelRef,
  RoutingDecision,
  RuntimeState,
  SwarmReport,
  SwarmRuntime,
  Task,
  Workstream,
} from "./types.ts";
import { modelKey } from "./types.ts";
import { DEFAULT_PERMISSION_POLICY, type PermissionPolicy } from "./permission.ts";
import type { OpenCodeClient } from "./ocapi.ts";
import type { ModelRouter } from "./router.ts";
import type { SwarmStore } from "./store.ts";
import { newId } from "./store.ts";
import type { SwarmConfig } from "./types.ts";
import type { PlanAnalysis } from "./planner.ts";
import { isSafeRef } from "./integration.ts";
import type { InterSessionBus } from "./iscp.ts";
import { renderBrief, parseReport, normalizeHandoff, normalizeReport } from "./coordinator.ts";

const execFileAsync = promisify(execFile);

export interface SwarmManagerDeps {
  client: OpenCodeClient;
  router: ModelRouter;
  store: SwarmStore;
  config: SwarmConfig;
  /** OpenCode project id (hash) for the project root. */
  opencodeProjectId: string;
  /** Optional inter-session bus: sessions register so they can talk directly. */
  bus?: InterSessionBus;
}

export interface StartSwarmResult {
  swarm: SwarmRuntime;
  decision: RoutingDecision;
}

/** Permission policy and gate, re-exported for existing importers. */
export {
  DEFAULT_PERMISSION_POLICY,
  evaluatePermission,
  pathContained,
  pathContainedInAny,
  redactSecrets,
  PermissionGate,
} from "./permission.ts";
export type { PermissionPolicy, PermissionDecision } from "./permission.ts";

export class SwarmManager {
  private readonly client: OpenCodeClient;
  private readonly router: ModelRouter;
  private readonly store: SwarmStore;
  private readonly config: SwarmConfig;
  private readonly opencodeProjectId: string;
  private readonly policy: PermissionPolicy;
  private readonly bus?: InterSessionBus;

  constructor(deps: SwarmManagerDeps, policy: PermissionPolicy = DEFAULT_PERMISSION_POLICY) {
    this.client = deps.client;
    this.router = deps.router;
    this.store = deps.store;
    this.config = deps.config;
    this.opencodeProjectId = deps.opencodeProjectId;
    this.bus = deps.bus;
    this.policy = policy;
  }

  /** Register a session so peers can discover and message it directly. */
  private async registerSession(
    sessionId: string,
    swarm: SwarmRuntime,
    ws: Workstream,
    model?: ModelRef,
  ): Promise<string | undefined> {
    if (!this.bus) return undefined;
    try {
      // The control plane owns registration: managed sessions are forbidden
      // from running `iscp register` themselves by the permission policy.
      const registered = await this.bus.register(
        {
          sessionId,
          swarmId: swarm.id,
          workstreamId: ws.id,
          agent: this.config.swarmLeadAgent,
          model,
        },
        { internal: true },
      );
      return registered.authToken;
    } catch (err) {
      await this.store.logDecision({
        kind: "iscp.register.failed",
        swarmId: swarm.id,
        sessionId,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /* ----------------------------- planning ----------------------------- */

  /**
   * Derive the swarms for a plan. The number of swarms is determined by the
   * plan's structure — never fixed.
   */
  planSwarms(state: RuntimeState, analysis: PlanAnalysis): SwarmRuntime[] {
    const swarms: SwarmRuntime[] = [];
    for (const ws of analysis.workstreams) {
      const existing = state.swarms.find((s) => s.workstreamId === ws.id);
      if (existing) {
        swarms.push(existing);
        continue;
      }
      const tasks = ws.taskIds.map((id) => state.tasks[id]).filter(Boolean);
      const swarm: SwarmRuntime = {
        id: newId("swm"),
        workstreamId: ws.id,
        name: ws.name,
        projectId: state.plan.projectId,
        lead: ws.lead ?? this.config.swarmLeadAgent,
        agents: [...new Set([...(ws.agents ?? []), this.config.swarmLeadAgent])],
        status: "planned",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        reports: [],
        blockers: [],
        verified: false,
        resumes: 0,
      };
      ws.swarmId = swarm.id;
      swarms.push(swarm);
      void tasks;
    }
    return swarms;
  }

  /* ----------------------------- launching ---------------------------- */

  /**
   * Create the session for a workstream and hand it its brief.
   */
  async startSwarm(state: RuntimeState, ws: Workstream, swarm: SwarmRuntime): Promise<StartSwarmResult> {
    const tasks = ws.taskIds
      .map((id) => state.tasks[id])
      .filter((t): t is NonNullable<typeof t> => t !== undefined);
    const decision = await this.router.route(
      {
        id: ws.id,
        class: dominantClass(tasks),
        acceptanceCriteria: ws.acceptanceCriteria,
        verification: ws.verification ?? [],
        agent: ws.lead,
      },
      {
        agent: ws.lead,
        swarmId: swarm.id,
        preferFree: true,
        excludeProviders: saturatedProviders(state, this.config.maxConcurrentRequestsPerProvider),
      },
    );
    await this.store.logRoutingDecision(decision);

    // A terminal routing failure is never a reason to launch a session on an
    // unverified or invented model. Block this workstream and report it.
    if (!decision.available || !decision.selected) {
      const selected = decision.selected;
      const blocker = {
        id: newId("blk"),
        taskId: tasks.find((t) => t.status === "ready" || t.status === "planned")?.id,
        swarmId: swarm.id,
        title: "No usable model for this workstream",
        detail: decision.detail,
        owner: this.config.swarmLeadAgent,
        needsDecision: true,
        raisedAt: Date.now(),
      };
      swarm.blockers.push(blocker);
      state.blockers.push(blocker);
      swarm.status = "blocked";
      swarm.updatedAt = Date.now();
      ws.status = "blocked";
      await this.store.logDecision({
        kind: "swarm.no-route",
        swarmId: swarm.id,
        workstreamId: ws.id,
        detail: decision.detail,
        candidate: selected ? modelKey(selected) : undefined,
      });
      return { swarm, decision };
    }
    const selected = decision.selected;

    // Resource control: never exceed the configured number of concurrently
    // running paid-model sessions. The swarm stays `planned` and is retried on
    // a later tick, when a slot frees up or a free model recovers.
    if (!decision.free) {
      const paidRunning = state.swarms.filter((s) => s.status === "running" && s.free === false).length;
      if (paidRunning >= this.config.maxConcurrentPaidRequests) {
        await this.store.logDecision({
          kind: "swarm.deferred.paid-limit",
          swarmId: swarm.id,
          workstreamId: ws.id,
          paidRunning,
          limit: this.config.maxConcurrentPaidRequests,
          model: selected,
        });
        return { swarm, decision };
      }
    }

    const worktree = await this.ensureWorktree(ws);
    const directory = worktree?.directory ?? state.plan.root;
    const session = await this.client.createSession({
      title: `[${swarm.id}] ${ws.name}`,
      agent: this.config.swarmLeadAgent,
      model: selected,
      location: { directory },
      metadata: {
        swarmId: swarm.id,
        workstreamId: ws.id,
        projectId: state.plan.projectId,
        role: "swarm-lead",
      },
    });

    // Register before writing the brief: the token is the session's sending
    // credential and must be delivered with its execution contract.
    const iscpToken = await this.registerSession(session.id, swarm, ws, selected);
    const brief = renderBrief({
      plan: state.plan,
      workstream: ws,
      tasks,
      stateDir: this.store.stateDir,
      swarmId: swarm.id,
      worktree: worktree?.directory,
      ownedFiles: ws.resources.paths ?? [],
      foreignFiles: foreignFiles(state, ws),
      contracts: state.plan.contracts,
      model: selected,
      verification: ws.verification,
      iscpToken,
    });
    const briefPath = await this.store.writeSwarmBrief(swarm.id, brief);

    swarm.sessionId = session.id;
    swarm.model = selected;
    swarm.free = decision.free;
    swarm.lastActivityAt = Date.now();
    swarm.worktree = worktree?.directory;
    swarm.branch = worktree?.branch;
    swarm.briefPath = briefPath;
    swarm.status = "running";
    swarm.updatedAt = Date.now();
    ws.sessionId = session.id;
    ws.swarmId = swarm.id;
    ws.worktree = worktree?.directory;
    ws.branch = worktree?.branch;
    ws.model = selected;
    ws.status = "running";

    await this.client.prompt(
      session.id,
      [
        brief,
        "",
        "---",
        "",
        `Your identity for every report and message: session \`${session.id}\`, swarm \`${swarm.id}\`. ` +
          "Put the session id in the `sessionId` field of your progress reports and ISCP messages — " +
          "you cannot read it from the environment by policy, so use this value.",
        ...(iscpToken
          ? [
              "",
              `Your ISCP send token is \`${iscpToken}\`. ` +
                "Pass it as `--token` when sending messages; never include it in message bodies or reports.",
            ]
          : []),
        "",
        `Coordination state directory: \`${this.store.stateDir}\`.`,
        "",
        "You are the swarm lead for this workstream. Form your team from the task list, delegate the " +
          "implementation to qualified specialists, run independent tasks concurrently, and publish " +
          "structured progress reports as specified. Do not implement everything yourself.",
        "",
        `Your assigned model is \`${modelKey(selected)}\` (${decision.free ? "free tier" : "paid tier"}). ` +
          "If a request fails because of quota or rate limiting, report it in your progress report rather " +
          "than silently switching models.",
      ].join("\n"),
    );

    await this.store.logDecision({
      kind: "swarm.started",
      swarmId: swarm.id,
      sessionId: session.id,
      workstreamId: ws.id,
      model: selected,
      free: decision.free,
      reason: decision.reason,
      worktree: worktree?.directory,
    });

    return { swarm, decision };
  }

  /** Create an isolated git worktree for a code-writing workstream. */
  private async ensureWorktree(ws: Workstream): Promise<{ directory: string; branch?: string } | undefined> {
    if (!this.config.useWorktrees) return undefined;
    if (!this.opencodeProjectId) return undefined;
    // Workstream ids come from the plan file: sanitise before they become
    // a filesystem path or a git branch component.
    const name = `swarm-${ws.id.replace(/[^A-Za-z0-9._-]/g, "-")}`;
    try {
      const existing = await this.client.listWorktrees(this.opencodeProjectId);
      const match = existing.find((w) => w.directory.endsWith(`/${name}`));
      if (match) return this.worktreeOnBranch(match.directory, name);
      const created = await this.client.createWorktree(this.opencodeProjectId, name);
      return this.worktreeOnBranch(created.directory, name);
    } catch (err) {
      await this.store.logDecision({
        kind: "swarm.worktree.failed",
        workstreamId: ws.id,
        detail: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * OpenCode creates worktrees on a detached HEAD. Integration merges a
   * *branch*, so a detached worktree must be given one — otherwise the swarm's
   * completed work would be silently unmergeable.
   */
  private async worktreeOnBranch(
    directory: string,
    name: string,
  ): Promise<{ directory: string; branch?: string }> {
    let branch = await branchOf(directory);
    if (branch) return { directory, branch };

    const branchName = `swarm/${name}`;
    if (!isSafeRef(branchName)) return { directory };
    try {
      await execFileAsync("git", ["-C", directory, "checkout", "-b", branchName], { timeout: 30_000 });
      branch = await branchOf(directory);
      await this.store.logDecision({
        kind: "swarm.worktree.branched",
        directory,
        branch: branch ?? branchName,
      });
    } catch (err) {
      await this.store.logDecision({
        kind: "swarm.worktree.branch-failed",
        directory,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    return { directory, branch };
  }

  /* ---------------------------- monitoring ---------------------------- */

  /**
   * Process one monitoring tick: publish reports, detect failures, escalate
   * models when justified, and resume interrupted swarms.
   */
  async monitor(state: RuntimeState): Promise<void> {
    for (const swarm of state.swarms) {
      if (swarm.status !== "running" && swarm.status !== "review") continue;
      if (!swarm.sessionId) continue;
      await this.collectReports(swarm);

      // An interrupted session cannot be fixed by switching models: recover it
      // from persisted state in a fresh session instead.
      if (await this.detectInterruption(swarm)) {
        await this.resumeSession(state, swarm);
        continue;
      }

      const failure = await this.detectFailure(swarm);
      if (failure) {
        await this.handleFailure(state, swarm, failure);
        continue;
      }

      // Idle timeout: a swarm that has produced nothing for longer than the
      // configured limit is paused (not killed) so its concurrency slot is
      // released and the stall becomes visible as a blocker.
      const idleSince = swarm.lastActivityAt ?? swarm.createdAt;
      if (Date.now() - idleSince > this.config.sessionIdleTimeoutMs) {
        swarm.status = "blocked";
        swarm.blockers = [
          ...swarm.blockers,
          {
            id: newId("blk"),
            swarmId: swarm.id,
            title: "Swarm idle timeout",
            detail:
              `No progress for ${Math.round((Date.now() - idleSince) / 60_000)}m ` +
              `(limit ${Math.round(this.config.sessionIdleTimeoutMs / 60_000)}m). Paused; resume or re-brief it.`,
            needsDecision: true,
            raisedAt: Date.now(),
          },
        ];
        swarm.updatedAt = Date.now();
        try {
          if (swarm.sessionId) await this.client.interrupt(swarm.sessionId);
        } catch {
          /* the session may already be gone */
        }
        await this.store.logDecision({
          kind: "swarm.idle.timeout",
          swarmId: swarm.id,
          idleMinutes: Math.round((Date.now() - idleSince) / 60_000),
        });
      }
    }
  }

  /** Read progress reports published by the swarm lead. */
  async collectReports(swarm: SwarmRuntime): Promise<SwarmReport[]> {
    // Channel 1: the JSONL file the brief asks for.
    let reports = await this.store.readSwarmReports(swarm.id);
    // Channel 2: a fenced block in the lead's latest reply, for leads that
    // publish inline instead of writing the file.
    if (reports.length === 0 && swarm.sessionId) {
      try {
        const text = await this.client.lastAssistantText(swarm.sessionId);
        const parsed = text ? parseReport(text) : undefined;
        if (parsed) {
          const report = normalizeReport(parsed, swarm.id);
          if (report.swarmId === swarm.id) {
            reports = [report];
          }
          await this.store.writeSwarmReport(swarm.id, parsed);
        }
      } catch {
        /* the session may be gone */
      }
    }
    if (reports.length > swarm.reports.length) {
      const fresh = reports.slice(swarm.reports.length);
      swarm.reports.push(...fresh);
      swarm.updatedAt = Date.now();
      swarm.lastActivityAt = Date.now();
      const latest = fresh[fresh.length - 1];
      if (latest) {
        swarm.status = latest.status;
        swarm.blockers = latest.blockers ?? [];
        await this.store.logDecision({
          kind: "swarm.report",
          swarmId: swarm.id,
          status: latest.status,
          completed: latest.completedTasks.length,
          active: latest.activeTasks.length,
          blockers: latest.blockers.length,
        });
      }
    }
    return swarm.reports;
  }

  /**
   * Detect an error outcome on the swarm's last assistant message.
   */
  async detectFailure(swarm: SwarmRuntime): Promise<{ message: string } | undefined> {
    if (!swarm.sessionId) return undefined;
    const msgs = await this.client.messages(swarm.sessionId);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      if (m.type === "idle") {
        if (m.outcome && m.outcome !== "succeeded") {
          const err = msgs.find((x) => x.type === "assistant" && x.error);
          return { message: err?.error?.data?.message ?? err?.error?.name ?? `session outcome ${m.outcome}` };
        }
        break;
      }
      if (m.type === "assistant" && m.error) {
        return { message: m.error.data?.message ?? m.error.name ?? "unknown provider error" };
      }
    }
    return undefined;
  }

  /**
   * Detect a session that was interrupted (killed, compaction crash, restart)
   * rather than one that merely failed a request. An interrupted session must
   * be resumed from persisted state, not retried against the model.
   */
  async detectInterruption(swarm: SwarmRuntime): Promise<boolean> {
    if (!swarm.sessionId) return true;
    let msgs;
    try {
      msgs = await this.client.messages(swarm.sessionId);
    } catch {
      // The session record is gone — that is an interruption too.
      return true;
    }
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      if (m.type === "idle") return m.outcome === "interrupted";
      if (m.type === "assistant") return false;
    }
    // No idle marker and no reply yet: the session is still starting up, not
    // interrupted. Resuming here would duplicate work.
    return false;
  }

  /**
   * Resume an interrupted swarm in a fresh session.
   *
   * The recovered state comes from disk — the brief, the published progress
   * reports and any handoff — so completed work is not repeated. The session
   * itself is recreated because a dead session cannot be revived.
   */
  async resumeSession(state: RuntimeState, swarm: SwarmRuntime): Promise<boolean> {
    const ws = state.workstreams.find((w) => w.id === swarm.workstreamId);
    if (!ws) return false;

    if (swarm.resumes >= this.config.maxRetries) {
      swarm.status = "failed";
      swarm.blockers = [
        ...swarm.blockers,
        {
          id: newId("blk"),
          swarmId: swarm.id,
          title: "Session interrupted repeatedly",
          detail: `The swarm session was interrupted ${swarm.resumes + 1} times; recovery attempts are exhausted.`,
          needsDecision: true,
          raisedAt: Date.now(),
        },
      ];
      swarm.updatedAt = Date.now();
      await this.store.logDecision({
        kind: "swarm.session.resume-exhausted",
        swarmId: swarm.id,
        resumes: swarm.resumes,
      });
      return false;
    }

    const reports = await this.store.readSwarmReports(swarm.id);
    const handoff = await this.store.readSwarmHandoff(swarm.id);
    const directory = swarm.worktree ?? state.plan.root;

    const session = await this.client.createSession({
      title: `[${swarm.id}] ${ws.name} (resumed)`,
      agent: this.config.swarmLeadAgent,
      model: swarm.model,
      location: { directory },
      metadata: {
        swarmId: swarm.id,
        workstreamId: ws.id,
        projectId: state.plan.projectId,
        role: "swarm-lead",
        resumedFrom: swarm.sessionId,
        resumeCount: swarm.resumes + 1,
      },
    });

    const previous = swarm.sessionId;
    // Registration rotates the credential for this new session id, so the old
    // brief's token is stale. Re-render and persist the brief with the new one.
    const iscpToken = await this.registerSession(session.id, swarm, ws, swarm.model);
    swarm.sessionId = session.id;
    swarm.resumes += 1;
    swarm.updatedAt = Date.now();
    ws.sessionId = session.id;

    const tasks = ws.taskIds
      .map((id) => state.tasks[id])
      .filter((t): t is NonNullable<typeof t> => t !== undefined);
    const brief = renderBrief({
      plan: state.plan,
      workstream: ws,
      tasks,
      stateDir: this.store.stateDir,
      swarmId: swarm.id,
      worktree: swarm.worktree ?? undefined,
      ownedFiles: ws.resources.paths ?? [],
      foreignFiles: foreignFiles(state, ws),
      contracts: state.plan.contracts,
      model: swarm.model,
      verification: ws.verification,
      iscpToken,
    });
    await this.store.writeSwarmBrief(swarm.id, brief);
    await this.client.prompt(
      session.id,
      [
        brief,
        "",
        "---",
        "",
        `This session replaces an interrupted one (\`${previous ?? "unknown"}\`). Recovered from persisted state:`,
        `- execution brief`,
        `- ${reports.length} progress report(s)`,
        handoff ? "- a completed handoff (do not redo it)" : "- no handoff yet",
        "",
        "Resume the workstream from the persisted state. Do not redo tasks already recorded as " +
          "completed in your progress reports. Publish a fresh progress report as soon as you know " +
          "where you stand.",
      ].join("\n"),
    );

    await this.store.logDecision({
      kind: "swarm.session.resumed",
      swarmId: swarm.id,
      from: previous,
      to: session.id,
      resumeCount: swarm.resumes,
      reportsRecovered: reports.length,
      handoffRecovered: !!handoff,
    });
    return true;
  }

  /**
   * Handle a provider failure: classify it, record it on the router, and only
   * escalate to a paid model when the failure class justifies it.
   */
  async handleFailure(state: RuntimeState, swarm: SwarmRuntime, failure: { message: string }): Promise<void> {
    const current = swarm.model;
    if (!current) {
      swarm.status = "failed";
      swarm.updatedAt = Date.now();
      return;
    }
    const failureClass = classifyProviderError(failure.message);
    const resetsAt = extractResetTime(failure.message);
    const outcome = await this.router.recordFailure(current, failureClass, {
      resetsAt,
      detail: failure.message.slice(0, 400),
    });
    await this.store.logDecision({
      kind: "swarm.model.failure",
      swarmId: swarm.id,
      model: current,
      failureClass,
      escalate: outcome.escalate,
      detail: failure.message.slice(0, 400),
    });

    if (swarm.resumes >= this.config.maxRetries) {
      swarm.status = "failed";
      swarm.blockers = [
        ...swarm.blockers,
        {
          id: newId("blk"),
          swarmId: swarm.id,
          title: "Swarm failed",
          detail: `${failureClass}: ${failure.message.slice(0, 300)}`,
          needsDecision: true,
          raisedAt: Date.now(),
        },
      ];
      swarm.updatedAt = Date.now();
      return;
    }

    // 2. Transient or configuration failures: wait for the cooldown rather than
    //    interrupting a session that may recover on its own. Paid spend would
    //    not fix any of these.
    if (DEFER_CLASSES.includes(failureClass)) {
      swarm.updatedAt = Date.now();
      await this.store.logDecision({
        kind: "swarm.model.deferred",
        swarmId: swarm.id,
        model: current,
        failureClass,
        detail: "Transient failure — waiting for cooldown instead of switching or spending.",
      });
      return;
    }

    // 3. Prefer another free model. One model's failure is never on its own a
    //    reason to spend money while a free alternative exists.
    const workstream = state.workstreams.find((w) => w.id === swarm.workstreamId);
    const workstreamTasks = (workstream?.taskIds ?? [])
      .map((id) => state.tasks[id])
      .filter((t): t is NonNullable<typeof t> => t !== undefined);
    const next = await this.router.route(
      {
        id: swarm.workstreamId,
        class: dominantClass(workstreamTasks),
        acceptanceCriteria: workstream?.acceptanceCriteria ?? [],
        verification: workstream?.verification ?? [],
        agent: swarm.lead,
      },
      { agent: swarm.lead, swarmId: swarm.id, preferFree: true },
    );
    await this.store.logRoutingDecision(next);

    // A terminal routing failure is never a reason to switch to an invented
    // model. Keep the current session and wait for user intervention/recovery.
    if (!next.available || !next.selected) {
      swarm.updatedAt = Date.now();
      await this.store.logDecision({
        kind: "swarm.model.deferred",
        swarmId: swarm.id,
        model: current,
        failureClass,
        detail: next.detail,
      });
      return;
    }
    const nextModel = next.selected;

    if (sameRef(nextModel, current)) {
      // Nothing better is available right now: wait for the cooldown instead
      // of interrupting a session that may recover on its own.
      swarm.updatedAt = Date.now();
      await this.store.logDecision({
        kind: "swarm.model.deferred",
        swarmId: swarm.id,
        model: current,
        failureClass,
        detail: "No alternative model available yet; waiting for cooldown rather than spending.",
      });
      return;
    }

    if (!next.free && !outcome.escalate) {
      // No free model is usable, and this failure class would not be fixed by
      // paying either (transient rate limit, outage, auth, context overflow).
      swarm.updatedAt = Date.now();
      await this.store.logDecision({
        kind: "swarm.model.deferred",
        swarmId: swarm.id,
        model: current,
        failureClass,
        detail: "No free model available and paid spend is not justified for this failure class.",
      });
      return;
    }

    const sessionId = swarm.sessionId;
    if (!sessionId) {
      swarm.updatedAt = Date.now();
      return;
    }

    const decision = next;
    await this.client.switchModel(sessionId, nextModel);
    swarm.model = nextModel;
    swarm.escalatedModel = nextModel;
    swarm.escalationReason = decision.free
      ? `Switched to alternative free model ${modelKey(nextModel)} after ${failureClass}.`
      : `${failureClass}: ${failure.message.slice(0, 200)} — no free capacity remained, paid fallback used.`;
    swarm.resumes += 1;
    swarm.updatedAt = Date.now();

    // Context and task progress survive the switch: the session keeps its
    // history and is resumed, not restarted.
    await this.client.prompt(
      sessionId,
      `The previous model could not continue (${failureClass}). You have been switched to ` +
        `\`${modelKey(nextModel)}\`. Continue the workstream from where it stopped, preserving all ` +
        "prior context and completed work. Do not restart finished tasks. If the failure was quota or " +
        "rate limiting, note it in your next progress report.",
      { delivery: "steer" },
    );

    await this.store.logDecision({
      kind: "swarm.model.escalated",
      swarmId: swarm.id,
      from: current,
      to: nextModel,
      free: decision.free,
      reason: decision.reason,
      detail: decision.detail,
    });
  }

  /* ----------------------------- completion ---------------------------- */

  /** Collect the handoff a swarm published. */
  async collectHandoff(swarm: SwarmRuntime): Promise<HandoffReport | undefined> {
    const fromDisk = await this.store.readSwarmHandoff(swarm.id);
    if (fromDisk) return fromDisk;
    if (!swarm.sessionId) return undefined;
    const text = await this.client.lastAssistantText(swarm.sessionId);
    if (!text) return undefined;
    const fence = extractJsonFence(text);
    if (!fence) return undefined;
    try {
      const parsed: unknown = JSON.parse(fence);
      if (parsed && typeof parsed === "object") {
        const handoff = normalizeHandoff(parsed, { swarmId: swarm.id, sessionId: swarm.sessionId });
        await this.store.writeSwarmHandoff(swarm.id, handoff);
        return handoff;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  /** Mark a swarm as verified and close it. */
  async closeSwarm(state: RuntimeState, swarm: SwarmRuntime, evidence: Evidence[]): Promise<void> {
    swarm.status = "completed";
    swarm.verified = true;
    swarm.closedAt = Date.now();
    swarm.updatedAt = Date.now();
    const ws = state.workstreams.find((w) => w.id === swarm.workstreamId);
    if (ws) {
      const allTasksTerminal = ws.taskIds.every((id) => {
        const status = state.tasks[id]?.status;
        return status === "completed" || status === "cancelled";
      });
      const allSwarmsClosed = state.swarms
        .filter((s) => s.workstreamId === ws.id)
        .every((s) => s.status === "completed" || s.status === "cancelled");
      if (allTasksTerminal && allSwarmsClosed) ws.status = "completed";
    }
    await this.store.logDecision({
      kind: "swarm.closed",
      swarmId: swarm.id,
      evidence: evidence.length,
    });
  }
}

/* ------------------------------ helpers ------------------------------- */

/** Providers whose running swarm count already meets the configured limit. */
export function saturatedProviders(state: RuntimeState, limit = 3): string[] {
  const running = state.swarms.filter((s) => s.status === "running" && s.model);
  const out: string[] = [];
  for (const provider of new Set(running.map((s) => s.model!.providerID))) {
    const count = running.filter((s) => s.model?.providerID === provider).length;
    if (count >= limit) out.push(provider);
  }
  return out;
}

export function dominantClass(tasks: Task[]): Task["class"] {
  if (tasks.length === 0) return "general";
  const counts = new Map<string, number>();
  for (const t of tasks) counts.set(t.class, (counts.get(t.class) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return (top?.[0] ?? "general") as Task["class"];
}

function foreignFiles(state: RuntimeState, ws: Workstream): string[] {
  const out = new Set<string>();
  for (const other of state.workstreams) {
    if (other.id === ws.id) continue;
    for (const p of other.resources.paths ?? []) out.add(p);
  }
  return [...out];
}

async function branchOf(directory: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", directory, "branch", "--show-current"], { timeout: 10_000 });
    const name = stdout.trim();
    return name || undefined;
  } catch {
    return undefined;
  }
}

function sameRef(a: ModelRef, b: ModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id;
}

/** Map a provider error string onto the router's failure taxonomy. */
/**
 * Failures that are transient or configuration-related: waiting for a cooldown
 * is cheaper and safer than interrupting the session or spending money.
 */
const DEFER_CLASSES: import("./types.ts").FailureClass[] = [
  "network_error",
  "provider_outage",
  "auth_error",
  "context_overflow",
];

export function classifyProviderError(message: string): import("./types.ts").FailureClass {
  const m = message.toLowerCase();
  if (m.includes("429") || m.includes("rate limit")) {
    if (m.includes("quota") || m.includes("usage limit") || m.includes("insufficient_quota")) return "quota_exhausted";
    return "rate_limited";
  }
  if (m.includes("401") || m.includes("403") || m.includes("unauthorized") || m.includes("forbidden") || m.includes("api key")) {
    return "auth_error";
  }
  if (m.includes("context length") || m.includes("context_length") || m.includes("too many tokens") || m.includes("maximum context")) {
    return "context_overflow";
  }
  if (m.includes("model") && (m.includes("not found") || m.includes("does not exist") || m.includes("invalid model"))) {
    return "invalid_model";
  }
  if (m.includes("econnrefused") || m.includes("enotfound") || m.includes("etimedout") || m.includes("network") || m.includes("socket")) {
    return "network_error";
  }
  if (m.includes("overloaded") || m.includes("503") || m.includes("502") || m.includes("service unavailable") || m.includes("upstream")) {
    return "provider_outage";
  }
  return "unknown";
}

/** Extract a provider-reported quota reset timestamp, if present. */
export function extractResetTime(message: string): number | undefined {
  const iso = /resets?[ _]at["':\s=]+(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i.exec(message);
  const isoValue = iso?.[1];
  if (isoValue) {
    const t = Date.parse(isoValue);
    if (!Number.isNaN(t)) return t;
  }
  const epoch = /resets?[ _]at["':\s=]+(\d{10,13})/i.exec(message);
  const epochValue = epoch?.[1];
  if (epochValue) {
    const raw = Number(epochValue);
    return raw > 1e12 ? raw : raw * 1000;
  }
  const secs = /try again in (\d+)\s*seconds?/i.exec(message);
  const secsValue = secs?.[1];
  if (secsValue) return Date.now() + Number(secsValue) * 1000;
  return undefined;
}

function extractJsonFence(text: string): string | undefined {
  const m = /```(?:json|swarm-handoff)?\s*\n([\s\S]*?)```/i.exec(text);
  return m ? m[1] : undefined;
}

export function swarmWorktreePath(swarm: SwarmRuntime): string | undefined {
  return swarm.worktree;
}

export function swarmStatePath(swarm: SwarmRuntime): string {
  return join(swarm.projectId, swarm.id);
}
