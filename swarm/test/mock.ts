/**
 * Test double for the OpenCode API.
 *
 * The mock behaves like the real control-plane dependency (sessions, model
 * catalogue, usage limits, worktrees) and lets a scenario script dictate how
 * each session behaves: complete, fail, rate-limit, interrupt. This is the
 * seam where the real behaviour of the swarm manager is exercised without
 * spending real model quota.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ModelInfo } from "../src/types.ts";
import { OpenCodeClient } from "../src/ocapi.ts";

export interface PromptBehaviour {
  /** Error to raise for the first N prompts on this session. */
  fail?: { count: number; status: number; body: string; message: string };
  /** Write a progress report for each prompt. */
  report?: { status: string; completedTasks: string[]; filesModified: string[] };
  /** Write a handoff after the session has been prompted this many times. */
  handoff?: { after: number; summary: string; filesModified: string[]; interfacesChanged?: string[] };
  /** Mark the session as interrupted (dies mid-run). */
  interruptAfter?: number;
}

export interface MockOptions {
  models?: ModelInfo[];
  usage?: { providerId: string; window: string; percent: number; limited: boolean; resetsAt?: number }[];
  agents?: { name: string; mode?: string; model?: string }[];
  projects?: { id: string; canonical: string }[];
  /** Per-session behaviour, keyed by session title. */
  behaviour?: Record<string, PromptBehaviour>;
  /** Behaviour for sessions without an explicit entry. */
  defaultBehaviour?: PromptBehaviour;
  worktreeRoot?: string;
}

const FREE_MODEL: ModelInfo = {
  id: "free-model-a",
  providerID: "opencode",
  name: "Free Model A",
  family: "flash",
  type: "chat",
  status: "active",
  enabled: true,
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  limit: { context: 200_000, output: 32_000 },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
};

const FREE_MODEL_B: ModelInfo = {
  ...FREE_MODEL,
  id: "free-model-b",
  name: "Free Model B",
  family: "code",
  limit: { context: 128_000, output: 32_000 },
};

const PAID_CHEAP: ModelInfo = {
  id: "paid-cheap",
  providerID: "opencode-go",
  name: "Paid Cheap",
  family: "flash",
  type: "chat",
  status: "active",
  enabled: true,
  cost: [{ input: 0.0001, output: 0.0002, cache: { read: 0, write: 0 } }],
  limit: { context: 256_000, output: 32_000 },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
};

const PAID_STRONG: ModelInfo = {
  ...PAID_CHEAP,
  id: "paid-strong",
  name: "Paid Strong",
  family: "pro",
  cost: [{ input: 0.0005, output: 0.001, cache: { read: 0, write: 0 } }],
  limit: { context: 400_000, output: 64_000 },
};

export const MOCK_FREE_MODELS = [FREE_MODEL, FREE_MODEL_B];
export const MOCK_PAID_MODELS = [PAID_CHEAP, PAID_STRONG];
export const MOCK_ALL_MODELS = [...MOCK_FREE_MODELS, ...MOCK_PAID_MODELS];

interface MockSession {
  id: string;
  title: string;
  agent?: string;
  model: { providerID: string; id: string };
  location?: { directory: string };
  metadata: Record<string, unknown>;
  messages: {
    type: string;
    role?: string;
    agent?: string;
    outcome?: string;
    text?: string;
    content?: { type: string; text?: string }[];
    error?: { name?: string; data?: { message?: string } };
    model?: { providerID: string; id: string };
    time: { created: number };
    snapshot?: { files?: string[] };
  }[];
  prompts: number;
  dead: boolean;
  files: string[];
  behaviour: PromptBehaviour;
  stateDir?: string;
  swarmId?: string;
}

export class MockOpenCodeClient extends OpenCodeClient {
  readonly sessions = new Map<string, MockSession>();
  readonly worktrees = new Map<string, { directory: string; strategy: string }>();
  private readonly options: MockOptions;
  private counter = 0;

  constructor(options: MockOptions = {}, stateDir?: string) {
    const usageProviderId = [...new Set((options.usage ?? []).map((u) => u.providerId))][0];
    super({ baseUrl: "http://mock.invalid", directory: stateDir, usageProviderId });
    this.options = options;
  }

  get stateDir(): string | undefined {
    return this.directory;
  }

  override async connect(): Promise<void> {
    /* no network */
  }

  override async info(): Promise<{ version: string; pid: number; urls: string[] }> {
    return { version: "2.3.0-mock", pid: 0, urls: ["http://mock.invalid"] };
  }

  override async listProjects(): Promise<{ id: string; canonical: string; vcs?: string }[]> {
    return this.options.projects ?? [{ id: "proj_mock", canonical: process.cwd() }];
  }

  override async listAgents(): Promise<{ name: string; mode?: string; model?: string }[]> {
    return (
      this.options.agents ?? [
        { name: "orchestrator", mode: "primary", model: "opencode-go/mimo-v2.6-flash" },
        { name: "swarm-lead", mode: "primary", model: "opencode/mimo-v2.6-flash-free" },
        { name: "backend-engineer", mode: "subagent", model: "opencode-go/deepseek-v4.1-flash" },
        { name: "ui-engineer", mode: "subagent", model: "opencode-go/mimo-v2.6-flash" },
        { name: "reviewer", mode: "subagent", model: "opencode-go/glm-5.3-flash" },
      ]
    );
  }

  override async listModels(): Promise<ModelInfo[]> {
    return this.options.models ?? MOCK_ALL_MODELS;
  }

  override async usageLimits(): Promise<{
    go?: Record<string, { percent?: number; limited?: boolean; resetsAt?: number }>;
    budgets?: unknown[];
  }> {
    const go: Record<string, { percent?: number; limited?: boolean; resetsAt?: number }> = {};
    for (const u of this.options.usage ?? []) {
      if (u.providerId !== "opencode-go") continue;
      go[u.window] = { percent: u.percent, limited: u.limited, resetsAt: u.resetsAt };
    }
    return { go };
  }

  override async createSession(input: {
    id?: string;
    title?: string;
    agent?: string;
    model?: { providerID: string; id: string };
    location?: { directory: string };
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string; projectID: string; agent?: string; title?: string; model?: { providerID: string; id: string }; metadata?: Record<string, unknown> }> {
    this.counter += 1;
    const id = input.id ?? `ses_mock_${this.counter}`;
    const title = input.title ?? `session-${this.counter}`;
    const behaviour = this.options.behaviour?.[title] ?? this.options.defaultBehaviour ?? {};
    const session: MockSession = {
      id,
      title,
      agent: input.agent,
      model: input.model ?? { providerID: "opencode", id: "free-model-a" },
      location: input.location,
      metadata: input.metadata ?? {},
      messages: [],
      prompts: 0,
      dead: false,
      files: [],
      behaviour,
      stateDir: this.directory,
      swarmId: typeof input.metadata?.["swarmId"] === "string" ? (input.metadata["swarmId"] as string) : undefined,
    };
    this.sessions.set(id, session);
    return { id, projectID: "proj_mock", agent: input.agent, title, model: session.model, metadata: session.metadata };
  }

  override async getSession(id: string): Promise<{ id: string; projectID: string }> {
    const s = this.sessions.get(id);
    if (!s) throw Object.assign(new Error("session not found"), { status: 404 });
    return { id: s.id, projectID: "proj_mock" };
  }

  override async listSessions(): Promise<{ id: string; projectID: string }[]> {
    return [...this.sessions.values()].map((s) => ({ id: s.id, projectID: "proj_mock" }));
  }

  override async prompt(
    id: string,
    text: string,
  ): Promise<{ id: string; sessionID: string }> {
    const s = this.sessions.get(id);
    if (!s) throw Object.assign(new Error("session not found"), { status: 404 });
    if (s.dead) throw Object.assign(new Error("session is dead"), { status: 404 });

    const injected = this.promptFailures.get(id);
    if (injected && injected.remaining > 0) {
      injected.remaining -= 1;
      if (injected.remaining <= 0) this.promptFailures.delete(id);
      throw Object.assign(new Error(injected.message), { status: 503 });
    }

    s.messages.push({ type: "user", role: "user", text, time: { created: Date.now() } });

    const b = s.behaviour;
    const promptIndex = s.prompts;
    s.prompts += 1;

    // A scripted failure takes precedence over completion.
    if (b.fail && promptIndex < b.fail.count) {
      s.messages.push({
        type: "idle",
        outcome: "failed",
        time: { created: Date.now() },
      });
      s.messages.push({
        type: "assistant",
        error: { name: "ProviderError", data: { message: b.fail.message } },
        time: { created: Date.now() },
      });
      return { id: `msg_${id}_${promptIndex}`, sessionID: id };
    }

    // Interruption: the session dies after N prompts.
    if (b.interruptAfter !== undefined && promptIndex + 1 >= b.interruptAfter) {
      s.dead = true;
      s.messages.push({ type: "idle", outcome: "interrupted", time: { created: Date.now() } });
      return { id: `msg_${id}_${promptIndex}`, sessionID: id };
    }

    // Publish a progress report on every prompt.
    if (b.report && s.stateDir && s.swarmId) {
      const report = {
        swarmId: s.swarmId,
        sessionId: id,
        status: b.report.status,
        completedTasks: b.report.completedTasks,
        activeTasks: [],
        upcomingTasks: [],
        filesModified: b.report.filesModified,
        interfacesChanged: [],
        testsExecuted: [],
        testResults: [],
        blockers: [],
        decisionsNeeded: [],
        remainingEstimate: "0h",
        at: Date.now(),
      };
      await mkdir(join(s.stateDir, "swarms", s.swarmId), { recursive: true });
      await writeFile(
        join(s.stateDir, "swarms", s.swarmId, "progress.jsonl"),
        `${JSON.stringify(report)}\n`,
        { flag: "a" },
      );
      s.files = [...s.files, ...b.report.filesModified];
    }

    // Publish a handoff once the session has been prompted enough.
    if (b.handoff && s.stateDir && s.swarmId && promptIndex + 1 >= b.handoff.after) {
      const handoff = {
        swarmId: s.swarmId,
        workstreamId: s.metadata["workstreamId"] ?? "",
        sessionId: id,
        status: "completed",
        summary: b.handoff.summary,
        completedTasks: [],
        filesModified: b.handoff.filesModified,
        interfacesChanged: b.handoff.interfacesChanged ?? [],
        contracts: [],
        testsExecuted: [],
        testResults: [],
        evidence: [],
        blockers: [],
        deviations: [],
        nextAction: "integrate",
        completedAt: Date.now(),
      };
      await mkdir(join(s.stateDir, "swarms", s.swarmId), { recursive: true });
      await writeFile(join(s.stateDir, "swarms", s.swarmId, "handoff.json"), JSON.stringify(handoff, null, 2));
      s.files = [...s.files, ...b.handoff.filesModified];
    }

    s.messages.push({
      type: "idle",
      outcome: "succeeded",
      time: { created: Date.now() },
    });
    s.messages.push({
      type: "assistant",
      agent: s.agent,
      model: s.model,
      content: [{ type: "text", text: "ACK" }],
      time: { created: Date.now() },
      snapshot: { files: s.files },
    });
    return { id: `msg_${id}_${promptIndex}`, sessionID: id };
  }

  override async waitForIdle(id: string): Promise<boolean> {
    const s = this.sessions.get(id);
    if (!s) return false;
    return !s.dead;
  }

  override async messages(id: string): Promise<ReturnType<OpenCodeClient["messages"]> extends Promise<infer T> ? T : never> {
    const s = this.sessions.get(id);
    if (!s) return [];
    return s.messages as never;
  }

  override async lastAssistantText(id: string): Promise<string | undefined> {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    for (let i = s.messages.length - 1; i >= 0; i--) {
      const m = s.messages[i];
      if (m?.type === "assistant" && !m.error) {
        const text = (m.content ?? []).map((c) => c.text ?? "").join("\n");
        if (text.trim()) return text;
      }
    }
    return undefined;
  }

  override async switchModel(id: string, model: { providerID: string; id: string }): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) throw Object.assign(new Error("session not found"), { status: 404 });
    s.model = model;
  }

  override async sessionDiff(): Promise<string> {
    return "";
  }

  override async sessionFiles(id: string): Promise<string[]> {
    return this.sessions.get(id)?.files ?? [];
  }

  override async createWorktree(_projectId: string, name: string): Promise<{ directory: string; strategy?: string }> {
    const directory = join(this.options.worktreeRoot ?? "/tmp/mock-worktrees", name);
    this.worktrees.set(directory, { directory, strategy: "git" });
    return { directory, strategy: "git" };
  }

  override async listWorktrees(): Promise<{ directory: string; strategy?: string }[]> {
    return [...this.worktrees.values()];
  }

  override async removeWorktree(directory: string): Promise<void> {
    this.worktrees.delete(directory);
  }

  /* ----------------------------- permissions ---------------------------- */

  /** Pending permission requests, injected by a test. */
  pendingPermissions: { id: string; sessionID: string; action: string; resources: string[]; message?: string }[] = [];
  permissionReplies: { requestID: string; decision: string; message?: string }[] = [];

  /** Prompt failures injected by a test: sessionId -> message + remaining count. */
  promptFailures = new Map<string, { message: string; remaining: number }>();

  /** Make the next `count` prompts to a session fail with `message`. */
  failPrompt(id: string, message: string, count = 999): void {
    this.promptFailures.set(id, { message, remaining: count });
  }

  override async listPermissionRequests(): Promise<{ id: string; sessionID: string; action: string; resources: string[] }[]> {
    return this.pendingPermissions;
  }

  override async replyPermission(
    sessionID: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    this.permissionReplies.push({ requestID, decision, message });
    this.pendingPermissions = this.pendingPermissions.filter((p) => p.id !== requestID);
  }

  /* ----------------------------- test helpers ---------------------------- */

  sessionModel(id: string): { providerID: string; id: string } | undefined {
    return this.sessions.get(id)?.model;
  }

  sessionPrompts(id: string): number {
    return this.sessions.get(id)?.prompts ?? 0;
  }

  kill(id: string): void {
    const s = this.sessions.get(id);
    if (s) s.dead = true;
  }

  /** Simulate a crashed or restarted OpenCode killing the session mid-run. */
  simulateInterruption(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    s.dead = true;
    s.messages.push({ type: "idle", outcome: "interrupted", time: { created: Date.now() } });
  }

  /** Set the behaviour of a session after creation. */
  setBehaviour(id: string, behaviour: PromptBehaviour): void {
    const s = this.sessions.get(id);
    if (s) s.behaviour = behaviour;
  }
}
