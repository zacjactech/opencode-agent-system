/**
 * Persistent coordination state.
 *
 * The control plane must survive OpenCode restarts, session failures, rate
 * limits, network interruptions and context compaction. Conversation history
 * is never the source of truth: every decision, task state, swarm record and
 * handoff lives here, on disk, in atomic writes.
 */

import { mkdir, readFile, writeFile, rename, appendFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, dirname, isAbsolute, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { normalizeHandoff, normalizeReport } from "./coordinator.ts";
import { redactData } from "./iscp.ts";
import { assertContainedPath } from "./permission.ts";
import type {
  Blocker,
  Evidence,
  HandoffReport,
  IntegrationRecord,
  ProjectPlan,
  RoutingDecision,
  RuntimeState,
  SwarmReport,
  SwarmRuntime,
  Task,
  Workstream,
} from "./types.ts";

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

async function writeAtomic(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, data, "utf8");
  await rename(tmp, path);
}

async function appendJsonl(path: string, entry: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  // Every JSONL sink is an audit trail: redact here so no caller can persist a
  // provider error, routing detail or structured payload verbatim.
  await appendFile(path, `${JSON.stringify(redactData(entry))}\n`, "utf8");
}

export class SwarmStore {
  readonly root: string;
  readonly stateDir: string;
  private readonly configuredDirName: string;
  private state?: RuntimeState;

  constructor(projectRoot: string, stateDirName = ".opencode-swarm", projectId = "default") {
    this.root = projectRoot;
    const dirName = stateDirName.replace(/^\.\//, "").replace(/\/+$/, "");
    if (!dirName || isAbsolute(dirName)) {
      throw new Error(`stateDir must be a relative directory inside the project: ${stateDirName}`);
    }
    const root = resolve(projectRoot);
    // Config-controlled paths are validated at the point of use: a symlinked
    // or traversing stateDir must never escape the managed project root.
    const stateRoot = assertContainedPath(resolve(root, dirName), [root], "stateDir");
    this.configuredDirName = dirName;
    this.stateDir = join(stateRoot, sanitize(projectId));
    assertContainedPath(this.stateDir, [root], "stateDir");
  }

  /** Configured state directory, before the per-project segment is appended. */
  get stateRoot(): string {
    return resolve(this.root, this.configuredDirName);
  }

  /** Path of the state directory relative to the project root. */
  get stateDirRelative(): string {
    return relative(this.root, this.stateRoot);
  }

  get planPath(): string {
    return join(this.stateDir, "plan.json");
  }

  get statePath(): string {
    return join(this.stateDir, "state.json");
  }

  get decisionsPath(): string {
    return join(this.stateDir, "decisions.jsonl");
  }

  get modelDecisionsPath(): string {
    return join(this.stateDir, "model-decisions.jsonl");
  }

  swarmDir(swarmId: string): string {
    return join(this.stateDir, "swarms", sanitize(swarmId));
  }

  /* ------------------------------ lifecycle ------------------------------ */

  async init(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    await mkdir(join(this.stateDir, "swarms"), { recursive: true });
    await this.excludeFromGit();
  }

  /**
   * Keep coordination state out of version control even if a project's
   * `.gitignore` is missing or rewritten: the state directory holds absolute
   * paths, session ids and the full command audit trail.
   */
  private async excludeFromGit(): Promise<void> {
    try {
      const gitDir = await this.gitCommonDir();
      if (!gitDir) return;
      const excludePath = join(gitDir, "info", "exclude");
      const marker = `# opencode-swarm coordination state\n${this.configuredDirName}/\n`;
      const current = await readFile(excludePath, "utf8").catch(() => "");
      if (current.includes(`${this.configuredDirName}/`)) return;
      await mkdir(join(gitDir, "info"), { recursive: true });
      await appendFile(excludePath, current.endsWith("\n") || current === "" ? marker : `\n${marker}`, "utf8");
    } catch {
      /* not a git repository, or git metadata is unwritable — .gitignore covers it */
    }
  }

  private async gitCommonDir(): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync("git", ["-C", this.root, "rev-parse", "--git-common-dir"], {
        timeout: 10_000,
      });
      const value = stdout.trim();
      if (!value) return undefined;
      return isAbsolute(value) ? value : resolve(this.root, value);
    } catch {
      return undefined;
    }
  }

  async savePlan(plan: ProjectPlan): Promise<void> {
    await this.init();
    await writeAtomic(this.planPath, JSON.stringify(plan, null, 2));
  }

  async loadPlan(): Promise<ProjectPlan | undefined> {
    try {
      return JSON.parse(await readFile(this.planPath, "utf8")) as ProjectPlan;
    } catch {
      return undefined;
    }
  }

  async saveState(state: RuntimeState): Promise<void> {
    this.state = state;
    state.updatedAt = Date.now();
    await this.init();
    await writeAtomic(this.statePath, JSON.stringify(state, null, 2));
  }

  async loadState(): Promise<RuntimeState | undefined> {
    if (this.state) return this.state;
    try {
      this.state = JSON.parse(await readFile(this.statePath, "utf8")) as RuntimeState;
      return this.state;
    } catch {
      return undefined;
    }
  }

  async hasState(): Promise<boolean> {
    return existsSync(this.statePath);
  }

  /** Append-only audit log of every control-plane decision. */
  async logDecision(entry: Record<string, unknown>): Promise<void> {
    await appendJsonl(this.decisionsPath, { at: Date.now(), ...entry });
  }

  async logRoutingDecision(decision: RoutingDecision): Promise<void> {
    await appendJsonl(this.modelDecisionsPath, decision);
  }

  /* ------------------------------- swarm I/O ---------------------------- */

  async writeSwarmBrief(swarmId: string, brief: string): Promise<string> {
    const path = join(this.swarmDir(swarmId), "brief.md");
    await writeAtomic(path, brief);
    return path;
  }

  async readSwarmBrief(swarmId: string): Promise<string | undefined> {
    try {
      return await readFile(join(this.swarmDir(swarmId), "brief.md"), "utf8");
    } catch {
      return undefined;
    }
  }

  async writeSwarmReport(swarmId: string, report: SwarmReport): Promise<void> {
    await appendJsonl(join(this.swarmDir(swarmId), "progress.jsonl"), report);
  }

  async readSwarmReports(swarmId: string): Promise<SwarmReport[]> {
    try {
      const raw = await readFile(join(this.swarmDir(swarmId), "progress.jsonl"), "utf8");
      return raw
        .split("\n")
        .filter((l) => l.trim())
        .flatMap((l) => {
          try {
            const parsed: unknown = JSON.parse(l);
            return parsed && typeof parsed === "object" ? [normalizeReport(parsed, swarmId)] : [];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  }

  async writeSwarmHandoff(swarmId: string, handoff: HandoffReport): Promise<string> {
    const path = join(this.swarmDir(swarmId), "handoff.json");
    await writeAtomic(path, JSON.stringify(handoff, null, 2));
    await writeAtomic(join(this.swarmDir(swarmId), "handoff.md"), renderHandoffMarkdown(handoff));
    return path;
  }

  async readSwarmHandoff(swarmId: string): Promise<HandoffReport | undefined> {
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.swarmDir(swarmId), "handoff.json"), "utf8"));
      // Agent-produced JSON is normalised before it is trusted by anything.
      return normalizeHandoff(raw, { swarmId });
    } catch {
      return undefined;
    }
  }

  async listSwarmsOnDisk(): Promise<string[]> {
    try {
      const entries = await readdir(join(this.stateDir, "swarms"));
      return entries.filter((e) => !e.startsWith("."));
    } catch {
      return [];
    }
  }

  async reset(): Promise<void> {
    await rm(this.stateDir, { recursive: true, force: true });
    this.state = undefined;
    await this.init();
  }
}

/* ------------------------------- helpers ------------------------------- */

export function renderHandoffMarkdown(handoff: HandoffReport): string {
  const lines: string[] = [];
  lines.push(`# Handoff — ${handoff.workstreamId}`);
  lines.push("");
  lines.push(`- **Swarm**: \`${handoff.swarmId}\``);
  lines.push(`- **Session**: \`${handoff.sessionId ?? "n/a"}\``);
  lines.push(`- **Status**: ${handoff.status}`);
  lines.push(`- **Completed at**: ${new Date(handoff.completedAt).toISOString()}`);
  lines.push("");
  lines.push("## Summary");
  lines.push(handoff.summary || "_none_");
  lines.push("");
  lines.push("## Completed tasks");
  lines.push(handoff.completedTasks.length ? handoff.completedTasks.map((t) => `- ${t}`).join("\n") : "_none_");
  lines.push("");
  lines.push("## Files modified");
  lines.push(handoff.filesModified.length ? handoff.filesModified.map((f) => `- ${f}`).join("\n") : "_none_");
  lines.push("");
  lines.push("## Interfaces changed");
  lines.push(handoff.interfacesChanged.length ? handoff.interfacesChanged.map((f) => `- ${f}`).join("\n") : "_none_");
  lines.push("");
  if (handoff.contracts.length) {
    lines.push("## Contracts");
    for (const c of handoff.contracts) lines.push(`- **${c.name}**: ${c.definition}`);
    lines.push("");
  }
  lines.push("## Tests");
  if (handoff.testsExecuted.length === 0) lines.push("_none_");
  else {
    for (const t of handoff.testResults) lines.push(`- \`${t.command}\` → **${t.result}**${t.detail ? ` — ${t.detail}` : ""}`);
  }
  lines.push("");
  lines.push("## Blockers");
  lines.push(handoff.blockers.length ? handoff.blockers.map((b) => `- ${b.title}: ${b.detail}`).join("\n") : "_none_");
  lines.push("");
  lines.push("## Deviations");
  lines.push(handoff.deviations.length ? handoff.deviations.map((d) => `- ${d}`).join("\n") : "_none_");
  lines.push("");
  lines.push(`**Next action:** ${handoff.nextAction}`);
  lines.push("");
  return lines.join("\n");
}

export function makeEvidence(kind: Evidence["kind"], source: string, detail: string): Evidence {
  return { kind, source, detail, at: Date.now() };
}

export function makeBlocker(
  title: string,
  detail: string,
  opts: Partial<Blocker> = {},
): Blocker {
  return {
    id: newId("blk"),
    title,
    detail,
    needsDecision: false,
    raisedAt: Date.now(),
    ...opts,
  };
}

export type { ProjectPlan, RuntimeState, SwarmRuntime, Workstream, Task, IntegrationRecord };

/** Sanitise an id before it becomes a path component. */
function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}
