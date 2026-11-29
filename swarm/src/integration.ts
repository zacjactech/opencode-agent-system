/**
 * Integration manager.
 *
 * Collects swarm deliverables, validates interface compatibility, inspects
 * schema and dependency changes, detects overlapping modifications, runs the
 * relevant automated checks, coordinates the Git integration, and returns
 * failed work to the responsible swarm. Only verified deliverables are
 * integrated.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { IntegrationRecord, RuntimeState, SwarmRuntime, Workstream } from "./types.ts";
import type { OpenCodeClient } from "./ocapi.ts";
import type { SwarmStore } from "./store.ts";
import { newId } from "./store.ts";
import type { SwarmConfig } from "./types.ts";
import {
  DEFAULT_PERMISSION_POLICY,
  coordinationDirsFor,
  evaluatePermission,
  isApprovedShellCommand,
  parseShellArgv,
  redactSecrets,
} from "./permission.ts";

const execFileAsync = promisify(execFile);

/**
 * Verification commands come from plan files, which are untrusted input. The
 * shared permission policy owns the narrow allow-list so a plan cannot approve
 * a command the gate would reject.
 */
export function isSafeVerificationCommand(command: string): boolean {
  if (typeof command !== "string") return false;
  // `runCommand` uses execFile, not a shell: redirection would be passed as a
  // literal argument rather than having its documented effect. Reject it here
  // even though the interactive permission gate can approve contained writes.
  const argv = parseShellArgv(command);
  if (argv.some((token) => [">", ">>", "<", "<<"].includes(token))) return false;
  return isApprovedShellCommand(command);
}

const DEPENDENCY_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "requirements.txt",
  "pyproject.toml",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "build.gradle",
  "composer.json",
];

export interface IntegrationDeps {
  client: OpenCodeClient;
  store: SwarmStore;
  config: SwarmConfig;
}

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number;
}

export class IntegrationManager {
  private readonly client: OpenCodeClient;
  private readonly store: SwarmStore;
  private readonly config: SwarmConfig;

  constructor(deps: IntegrationDeps) {
    this.client = deps.client;
    this.store = deps.store;
    this.config = deps.config;
  }

  /**
   * Validate a swarm's deliverable without touching the integration branch.
   *
   * `alreadyIntegrated` holds branches merged earlier in the same pass, so a
   * later candidate is checked against work that is no longer in `review`.
   */
  async validate(state: RuntimeState, swarm: SwarmRuntime, alreadyIntegrated: ReadonlySet<string> = new Set()): Promise<IntegrationRecord> {
    const record: IntegrationRecord = {
      id: newId("int"),
      swarmId: swarm.id,
      workstreamId: swarm.workstreamId,
      branch: swarm.branch,
      worktree: swarm.worktree,
      status: "pending",
      interfaceFindings: [],
      overlappingFiles: [],
      dependencyChanges: [],
      commandsRun: [],
      conflicts: [],
    };

    const ws = state.workstreams.find((w) => w.id === swarm.workstreamId);
    const handoff = swarm.handoff ?? (await this.store.readSwarmHandoff(swarm.id));

    // 1. Files actually touched.
    const modified = await this.collectModifiedFiles(swarm);
    const owned = new Set(ws?.resources.paths ?? []);
    const declared = new Set(handoff?.filesModified ?? []);
    for (const file of modified) {
      if (owned.size > 0 && !owned.has(file) && !declared.has(file)) {
        record.interfaceFindings.push(
          `File \`${file}\` is outside the workstream's declared ownership boundary.`,
        );
      }
    }

    // 2. Overlapping modifications with other swarms. Simultaneous `review`
    //    swarms are just as real a conflict as already-merged work.
    for (const other of state.swarms) {
      if (other.id === swarm.id) continue;
      const inPass = other.status === "review" || other.status === "completed" || alreadyIntegrated.has(other.id);
      if (!inPass) continue;
      if (!(await this.hasHandoff(other))) continue;
      const otherFiles = await this.collectModifiedFiles(other);
      const overlap = modified.filter((f) => otherFiles.includes(f));
      if (overlap.length) {
        record.overlappingFiles.push(...overlap.map((f) => `${f} (also touched by ${other.id})`));
      }
    }

    // 3. Dependency and schema changes.
    for (const file of modified) {
      if (DEPENDENCY_FILES.includes(file)) record.dependencyChanges.push(file);
    }

    // 4. Interface compatibility against the shared contracts.
    for (const change of handoff?.interfacesChanged ?? []) {
      const contract = state.plan.contracts.find((c) => c.name === change || c.name.includes(change));
      if (!contract) {
        record.interfaceFindings.push(
          `Interface \`${change}\` was changed without a corresponding contract in the shared plan.`,
        );
      }
    }

    // 5. Run the workstream's verification commands. Plan files are untrusted:
    // every command is checked against the same permission policy used for
    // model-issued shell requests before anything is executed.
    const commands = ws?.verification ?? [];
    const cwd = swarm.worktree ?? state.plan.root;
    const roots = [state.plan.root, ...(swarm.worktree ? [swarm.worktree] : [])];
    for (const command of commands) {
      // runCommand re-validates immediately before spawning, so a mutable
      // policy or a changed command can never slip between check and use.
      const result = await this.runCommand(command, cwd, roots);
      record.commandsRun.push({
        command: redactSecrets(command),
        exitCode: result.code,
        detail: result.code === 0 ? "ok" : redactSecrets((result.stderr || result.stdout).slice(0, 300)),
      });
    }

    const failed = record.commandsRun.some((c) => c.exitCode !== 0);
    const blocking =
      record.overlappingFiles.length > 0 || failed || record.interfaceFindings.length > 0;
    record.status = blocking ? "failed" : "validated";
    record.detail = failed
      ? "One or more verification commands failed."
      : record.interfaceFindings.length > 0
        ? "Interface or ownership findings must be resolved before integration."
        : record.overlappingFiles.length
          ? "Overlapping modifications require an explicit owner before integration."
          : "Deliverable validated.";

    return record;
  }

  /**
   * Merge a validated swarm into the integration branch. Conflicts are never
   * resolved automatically — they are reported and the work is returned to the
   * responsible swarm.
   */
  async integrate(state: RuntimeState, swarm: SwarmRuntime, record: IntegrationRecord): Promise<IntegrationRecord> {
    if (record.status !== "validated") {
      record.status = "rejected";
      record.detail = `Deliverable not validated — integration refused. ${record.detail ?? ""}`.trim();
      await this.store.logDecision({
        kind: "integration.rejected",
        swarmId: swarm.id,
        detail: redactSecrets(record.detail ?? ""),
      });
      return record;
    }

    const root = state.plan.root;
    const branch = swarm.branch;
    if (!branch) {
      record.status = "merged";
      record.mergedAt = Date.now();
      record.detail = "No branch to merge (swarm worked in the primary worktree).";
      return record;
    }

    const integrationBranch = `swarm/integration/${state.plan.id}`;
    if (!isSafeRef(integrationBranch) || (branch && !isSafeRef(branch))) {
      record.status = "failed";
      record.detail = "Refused: a branch name derived from the plan is not a valid git ref.";
      return record;
    }
    const checkout = await this.git(root, ["rev-parse", "--verify", integrationBranch]);
    if (checkout.code !== 0) {
      const created = await this.git(root, ["checkout", "-b", integrationBranch]);
      if (created.code !== 0) {
        record.status = "failed";
        record.detail = `Could not create the integration branch: ${created.stderr || created.stdout}`.trim();
        return record;
      }
    } else {
      const switched = await this.git(root, ["checkout", integrationBranch]);
      if (switched.code !== 0) {
        record.status = "failed";
        record.detail = `Could not check out the integration branch: ${switched.stderr || switched.stdout}`.trim();
        return record;
      }
    }

    // A merge carries *commits*, not working-tree files. Agents frequently
    // leave their work uncommitted in the worktree, so commit it here — on the
    // swarm's own branch — before merging, otherwise integration would report
    // success while shipping nothing.
    if (record.worktree && existsSync(record.worktree)) {
      const dirty = await this.git(record.worktree, ["status", "--porcelain"]);
      if (dirty.stdout.trim()) {
        const staged = await this.git(record.worktree, ["add", "-A"]);
        if (staged.code !== 0) {
          record.status = "failed";
          record.detail = `Could not stage the swarm's work: ${staged.stderr || staged.stdout}`.trim();
          return record;
        }
        const committed = await this.git(record.worktree, [
          "commit",
          "-m",
          `swarm ${swarm.id}: integrate workstream ${swarm.workstreamId}`,
        ]);
        if (committed.code !== 0) {
          record.status = "failed";
          record.detail = `Could not commit the swarm's work: ${committed.stderr || committed.stdout}`.trim();
          return record;
        }
        record.detail = `Committed uncommitted worktree changes before merging (${record.worktree}).`;
      }
    }

    const merge = await this.git(root, ["merge", "--no-ff", "--no-edit", "--", branch]);
    if (merge.code !== 0) {
      await this.git(root, ["merge", "--abort"]);
      record.status = "failed";
      record.conflicts = (merge.stderr || merge.stdout)
        .split("\n")
        .filter((l) => l.includes("CONFLICT") || l.includes("conflict"))
        .map((l) => l.trim());
      record.detail = "Git merge conflict — the work was returned to the responsible swarm.";
      await this.store.logDecision({
        kind: "integration.conflict",
        swarmId: swarm.id,
        conflicts: record.conflicts,
      });
      return record;
    }

    record.status = "merged";
    record.mergedAt = Date.now();
    record.detail = `Merged branch ${branch} into ${integrationBranch}.`;
    await this.store.logDecision({
      kind: "integration.merged",
      swarmId: swarm.id,
      branch,
      integrationBranch,
    });
    return record;
  }

  /** Validate and integrate every swarm that has a completed handoff. */
  async integrateAll(state: RuntimeState): Promise<IntegrationRecord[]> {
    const records: IntegrationRecord[] = [];
    const integrated = new Set<string>();
    // A merged swarm stays in state (and may remain `completed`) so overlap
    // checks can still see it. It is never a merge candidate again: re-running
    // validation would replay commands and duplicate audit/report records.
    const alreadyMerged = new Set(
      state.integration.filter((r) => r.status === "merged").map((r) => r.swarmId),
    );
    // `completed` swarms remain in state for overlap checks only; only a
    // swarm still waiting in `review` can become a merge candidate. A swarm
    // merged in an earlier tick but not yet marked completed is skipped by
    // `alreadyMerged`, so a crash between merge and status update cannot
    // replay the merge.
    const candidates = state.swarms.filter((s) => s.status === "review" && !alreadyMerged.has(s.id));
    for (const swarm of candidates) {
      const handoff = swarm.handoff ?? (await this.store.readSwarmHandoff(swarm.id));
      if (!handoff) continue;

      const unresolvedDecision = handoff.blockers.some((b) => b.needsDecision && !b.resolvedAt);
      if (handoff.status === "blocked" || handoff.status === "failed" || unresolvedDecision) {
        const detail = `Handoff is ${handoff.status}${unresolvedDecision ? " with unresolved blockers" : ""}: ${handoff.summary}`;
        const record: IntegrationRecord = {
          id: newId("int"),
          swarmId: swarm.id,
          workstreamId: swarm.workstreamId,
          branch: swarm.branch,
          worktree: swarm.worktree,
          status: "rejected",
          interfaceFindings: [],
          overlappingFiles: [],
          dependencyChanges: [],
          commandsRun: [],
          conflicts: [],
          detail: `Blocked handoff not integrated — ${detail}`,
        };
        records.push(record);
        state.integration.push(record);
        swarm.status = handoff.status === "failed" ? "failed" : "blocked";
        swarm.verified = false;
        swarm.blockers = [
          ...swarm.blockers,
          { id: newId("blk"), swarmId: swarm.id, title: "Blocked handoff", detail, needsDecision: true, raisedAt: Date.now() },
        ];
        this.resetReviewedTasks(state, swarm.workstreamId, `Handoff ${swarm.id} was not integrated: ${detail}`);
        const ws = state.workstreams.find((w) => w.id === swarm.workstreamId);
        if (ws) ws.status = swarm.status;
        continue;
      }

      const record = await this.validate(state, swarm, integrated);
      const result = await this.integrate(state, swarm, record);
      records.push(result);
      state.integration.push(result);
      if (result.status === "merged") {
        swarm.verified = true;
        integrated.add(swarm.id);
      } else {
        // Failed work returns to the responsible swarm, and staged tasks go
        // back to a runnable state with an explicit blocker instead of being
        // silently left completed.
        swarm.status = "failed";
        swarm.blockers = [
          ...swarm.blockers,
          {
            id: newId("blk"),
            swarmId: swarm.id,
            title: "Integration failed",
            detail: result.detail ?? "Integration failed.",
            needsDecision: true,
            raisedAt: Date.now(),
          },
        ];
        this.resetReviewedTasks(state, swarm.workstreamId, `Integration of ${swarm.id} failed: ${result.detail ?? "unknown reason"}`);
        const ws = state.workstreams.find((w) => w.id === swarm.workstreamId);
        if (ws) ws.status = "failed";
      }
    }
    return records;
  }

  /** Return staged tasks to a runnable state after a failed integration. */
  private resetReviewedTasks(state: RuntimeState, workstreamId: string, detail: string): void {
    const ws = state.workstreams.find((w) => w.id === workstreamId);
    for (const taskId of ws?.taskIds ?? []) {
      const task = state.tasks[taskId];
      if (!task || task.status !== "review") continue;
      task.status = task.attempts > 0 ? "ready" : "planned";
      task.blockers = [
        ...(task.blockers ?? []),
        { id: newId("blk"), taskId, title: "Integration failed", detail, needsDecision: true, raisedAt: Date.now() },
      ];
    }
  }

  /** A swarm is comparable when it published a handoff (in memory or on disk). */
  private async hasHandoff(swarm: SwarmRuntime): Promise<boolean> {
    if (swarm.handoff) return true;
    try {
      return (await this.store.readSwarmHandoff(swarm.id)) !== undefined;
    } catch {
      return false;
    }
  }

  /** Files changed by a swarm, from its session snapshot and its worktree. */
  private async collectModifiedFiles(swarm: SwarmRuntime): Promise<string[]> {
    const files = new Set<string>();
    if (swarm.sessionId) {
      try {
        for (const f of await this.client.sessionFiles(swarm.sessionId)) files.add(f);
      } catch {
        /* session may be gone */
      }
    }
    if (swarm.worktree && existsSync(swarm.worktree)) {
      const status = await this.git(swarm.worktree, ["status", "--porcelain"]);
      for (const line of status.stdout.split("\n")) {
        const m = /^..\s+(.+)$/.exec(line.trim());
        if (m?.[1]) files.add(m[1]);
      }
    }
    return [...files];
  }

  private async runCommand(command: string, cwd: string, roots: string[]): Promise<GitResult> {
    // Re-validate at the execution boundary: no shell is involved, and every
    // invocation is checked against the same policy used for agent requests.
    if (!isSafeVerificationCommand(command)) {
      return { ok: false, stdout: "", stderr: "verification command rejected by policy", code: 126 };
    }
    const verdict = evaluatePermission(
      { action: "shell", resources: [command] },
      DEFAULT_PERMISSION_POLICY,
      roots,
      coordinationDirsFor(this.store, roots),
    );
    if (verdict.decision !== "once") {
      return { ok: false, stdout: "", stderr: `verification command rejected: ${verdict.reason}`, code: 126 };
    }
    const argv = parseShellArgv(command);
    const executable = argv[0];
    if (!executable) {
      return { ok: false, stdout: "", stderr: "verification command rejected by policy", code: 126 };
    }
    try {
      // execFile with an explicit argv: no `bash -c`, so no hidden expansion.
      const { stdout, stderr } = await execFileAsync(executable, argv.slice(1), {
        cwd: existsSync(cwd) ? cwd : process.cwd(),
        timeout: 15 * 60_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return { ok: true, stdout, stderr, code: 0 };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return {
        ok: false,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)),
        code: typeof e.code === "number" ? e.code : 1,
      };
    }
  }

  private async git(cwd: string, args: string[]): Promise<GitResult> {
    try {
      const { stdout, stderr } = await execFileAsync("git", args, {
        cwd,
        timeout: 5 * 60_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return { ok: true, stdout, stderr, code: 0 };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; code?: number };
      return {
        ok: false,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)),
        code: typeof e.code === "number" ? e.code : 1,
      };
    }
  }
}

/** Git refs derived from plan data must look like refs and never start with a dash. */
export function isSafeRef(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) && !name.includes("..") && !name.includes("@{");
}

export function integrationRoot(planRoot: string): string {
  return join(planRoot, ".opencode-swarm");
}

export function workstreamOf(state: RuntimeState, swarm: SwarmRuntime): Workstream | undefined {
  return state.workstreams.find((w) => w.id === swarm.workstreamId);
}
