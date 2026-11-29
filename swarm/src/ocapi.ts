/**
 * Thin, typed client for the OpenCode v2 HTTP API.
 *
 * Everything the control plane needs from OpenCode goes through here:
 * session lifecycle, prompting, model switching, worktrees, the live model
 * catalogue and provider usage limits. No credentials are ever logged or
 * returned by this module.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { AgentId, ModelInfo, ModelRef, UsageSnapshot } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface OpenCodeClientOptions {
  /** Explicit server URL, e.g. http://127.0.0.1:49374 */
  baseUrl?: string;
  /** Basic-auth password for the local server (never logged). */
  password?: string;
  /** Directory used for the project context. */
  directory?: string;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Provider id assigned to `go` usage windows; unknown when not discovered. */
  usageProviderId?: string;
}

export interface SessionCreateInput {
  id?: string;
  parentID?: string;
  title?: string;
  agent?: AgentId;
  model?: ModelRef;
  location?: { directory: string };
  metadata?: Record<string, unknown>;
  permissions?: { action: string; resource: string; effect: string }[];
}

export interface SessionInfo {
  id: string;
  parentID?: string;
  projectID: string;
  agent?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  model?: { providerID: string; id: string };
  permissions?: { action: string; resource: string; effect: string }[];
  location?: { directory: string };
  time?: { created?: number; updated?: number };
  cost?: number;
  tokens?: Record<string, number>;
}

export interface MessageInfo {
  id: string;
  type: string;
  role?: string;
  agent?: string;
  outcome?: string;
  error?: { name?: string; data?: { message?: string } };
  text?: string;
  content?: { type: string; text?: string }[];
  time?: { created?: number; completed?: number };
  model?: { providerID: string; id: string };
  tokens?: { input?: number; output?: number; reasoning?: number };
  cost?: number;
  snapshot?: { files?: string[] };
}

export interface WorktreeInfo {
  directory: string;
  strategy?: string;
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
  source?: string;
}

/** Raised for API failures, carrying a classified failure class. */
export class OpenCodeApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly failureClass: import("./types.ts").FailureClass;

  constructor(message: string, status: number, body: string, failureClass: import("./types.ts").FailureClass = "unknown") {
    super(message);
    this.name = "OpenCodeApiError";
    this.status = status;
    this.body = body;
    this.failureClass = failureClass;
  }
}

/** Classify an error so the router escalates only when it is justified. */
export function classifyFailure(status: number, body: string): import("./types.ts").FailureClass {
  const text = `${body}`.toLowerCase();
  if (status === 401 || status === 403) return "auth_error";
  if (status === 429) {
    if (text.includes("quota") || text.includes("limit reached") || text.includes("insufficient")) return "quota_exhausted";
    return "rate_limited";
  }
  if (text.includes("context") && (text.includes("length") || text.includes("too long") || text.includes("overflow"))) {
    return "context_overflow";
  }
  if (text.includes("model") && (text.includes("not found") || text.includes("invalid") || text.includes("unknown model"))) {
    return "invalid_model";
  }
  if (text.includes("econnrefused") || text.includes("enotfound") || text.includes("econnreset") || text.includes("socket hang up")) {
    return "network_error";
  }
  if (text.includes("overloaded") || text.includes("service unavailable") || text.includes("502") || text.includes("503")) {
    return "provider_outage";
  }
  return "unknown";
}

export class OpenCodeClient {
  private baseUrl?: string;
  private password?: string;
  readonly directory?: string;
  private readonly timeoutMs: number;
  private usageProviderId?: string;
  private headers: Record<string, string> = {};

  constructor(options: OpenCodeClientOptions = {}) {
    this.baseUrl = options.baseUrl;
    this.password = options.password;
    this.directory = options.directory;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.usageProviderId = options.usageProviderId;
  }

  /** Bind usage windows to a provider discovered by the caller. */
  setUsageProviderId(providerId: string | undefined): void {
    this.usageProviderId = providerId;
  }

  /** Resolve the server URL and credentials without ever exposing them. */
  async connect(): Promise<void> {
    if (!this.baseUrl) this.baseUrl = await discoverServerUrl();
    if (!this.password) this.password = await discoverPassword();
    if (this.password) {
      this.headers["authorization"] = `Basic ${Buffer.from(`opencode:${this.password}`).toString("base64")}`;
    }
  }

  get url(): string {
    if (!this.baseUrl) throw new Error("OpenCode client is not connected");
    return this.baseUrl.replace(/\/$/, "");
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    if (!this.baseUrl) await this.connect();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(`${this.url}${path}`, {
        method,
        headers: {
          ...this.headers,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new OpenCodeApiError(
          `OpenCode API ${method} ${path} failed with ${res.status}`,
          res.status,
          text.slice(0, 2000),
          classifyFailure(res.status, text),
        );
      }
      if (!text) return undefined as T;
      return JSON.parse(text) as T;
    } catch (err) {
      if (err instanceof OpenCodeApiError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      const failureClass: import("./types.ts").FailureClass =
        err instanceof Error && err.name === "AbortError" ? "network_error" : classifyFailure(0, message);
      throw new OpenCodeApiError(`OpenCode API ${method} ${path} failed`, 0, message, failureClass);
    } finally {
      clearTimeout(timer);
    }
  }

  /* ------------------------------ server ----------------------------- */

  async info(): Promise<{ version: string; pid: number; urls: string[]; capabilities?: Record<string, unknown> }> {
    return this.request("GET", "/api/info");
  }

  async listProjects(): Promise<{ id: string; canonical: string; vcs?: string }[]> {
    return this.request("GET", "/api/project");
  }

  async listAgents(): Promise<{ name: string; mode?: string; model?: string }[]> {
    const res = await this.request<{ data?: unknown[] } | unknown[]>("GET", "/api/agent");
    const arr = Array.isArray(res) ? res : (res?.data ?? []);
    return arr.map((raw) => {
      const a = raw as { name?: string; mode?: string; model?: unknown };
      let model: string | undefined;
      if (typeof a.model === "string") {
        model = a.model;
      } else if (a.model && typeof a.model === "object") {
        // The API returns `{ providerID, id, variant }` for some agents.
        const m = a.model as { providerID?: string; id?: string };
        if (m.providerID && m.id) model = `${m.providerID}/${m.id}`;
      }
      return { name: a.name ?? "", mode: a.mode, model };
    });
  }

  /* ------------------------------ models ----------------------------- */

  async listModels(): Promise<ModelInfo[]> {
    const res = await this.request<{ data?: ModelInfo[] } | ModelInfo[]>("GET", "/api/model");
    return Array.isArray(res) ? res : (res?.data ?? []);
  }

  /** Provider usage limits — percentages and reset times only. */
  async usageLimits(): Promise<{
    workspace?: { id?: string; name?: string; usageURL?: string };
    go?: Record<string, { percent?: number; limited?: boolean; resetsAt?: number }>;
    budgets?: unknown[];
  }> {
    const res = await this.request<{
      location?: unknown;
      data?: { workspace?: unknown; go?: Record<string, unknown>; budgets?: unknown[] };
      workspace?: unknown;
      go?: Record<string, unknown>;
      budgets?: unknown[];
    }>("GET", "/api/experimental/usage/limits");
    // The endpoint returns `{ location, data }`; accept either shape.
    const payload = res && typeof res === "object" && "data" in res && res.data ? res.data : res;
    return payload as {
      workspace?: { id?: string; name?: string; usageURL?: string };
      go?: Record<string, { percent?: number; limited?: boolean; resetsAt?: number }>;
      budgets?: unknown[];
    };
  }

  /** Normalised usage snapshot used by the router. */
  async usageSnapshots(): Promise<UsageSnapshot[]> {
    const limits = await this.usageLimits();
    const out: UsageSnapshot[] = [];
    const go = limits.go ?? {};
    for (const [window, value] of Object.entries(go)) {
      out.push({
        providerId: this.usageProviderId ?? "unknown",
        window,
        percent: value?.percent ?? 0,
        limited: value?.limited ?? false,
        resetsAt: value?.resetsAt,
      });
    }
    if (limits.budgets && Array.isArray(limits.budgets)) {
      for (const budget of limits.budgets as Record<string, unknown>[]) {
        const providerId = typeof budget["providerId"] === "string" ? (budget["providerId"] as string) : "unknown";
        const remaining = typeof budget["remaining"] === "number" ? (budget["remaining"] as number) : 0;
        const limit = typeof budget["limit"] === "number" ? (budget["limit"] as number) : 0;
        const percent = limit > 0 ? Math.round(((limit - remaining) / limit) * 100) : 0;
        out.push({ providerId, window: "budget", percent, limited: remaining <= 0 });
      }
    }
    return out;
  }

  /* ----------------------------- sessions ---------------------------- */

  async createSession(input: SessionCreateInput): Promise<SessionInfo> {
    const res = await this.request<{ data: SessionInfo }>("POST", "/api/session", input);
    return res.data;
  }

  async getSession(id: string): Promise<SessionInfo> {
    const res = await this.request<{ data: SessionInfo }>("GET", `/api/session/${id}`);
    return res.data;
  }

  async listSessions(): Promise<SessionInfo[]> {
    const res = await this.request<{ data?: SessionInfo[] } | SessionInfo[]>("GET", "/api/session");
    return Array.isArray(res) ? res : (res?.data ?? []);
  }

  async prompt(
    id: string,
    text: string,
    options: { files?: { url: string; filename?: string }[]; delivery?: "steer" | "queue" } = {},
  ): Promise<{ id: string; sessionID: string }> {
    const res = await this.request<{ data: { id: string; sessionID: string } }>(
      "POST",
      `/api/session/${id}/prompt`,
      { text, files: options.files ?? [], delivery: options.delivery ?? "steer" },
      120_000,
    );
    return res.data;
  }

  /** Wait until the session goes idle. Returns false on timeout. */
  async waitForIdle(id: string, timeoutMs: number): Promise<boolean> {
    try {
      await this.request("POST", `/api/experimental/session/${id}/wait`, {}, Math.min(timeoutMs, 600_000));
      return true;
    } catch (err) {
      if (err instanceof OpenCodeApiError && err.status === 0) return false;
      throw err;
    }
  }

  async messages(id: string): Promise<MessageInfo[]> {
    const res = await this.request<{ data?: MessageInfo[] } | MessageInfo[]>("GET", `/api/session/${id}/message`);
    return Array.isArray(res) ? res : (res?.data ?? []);
  }

  /** Text of the most recent assistant message, optionally filtered. */
  async lastAssistantText(id: string): Promise<string | undefined> {
    const msgs = await this.messages(id);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      if (m.type === "assistant") {
        const text = (m.content ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n");
        if (text.trim()) return text;
      }
    }
    return undefined;
  }

  async switchModel(id: string, model: ModelRef): Promise<void> {
    await this.request("POST", `/api/session/${id}/model`, { model });
  }

  async interrupt(id: string): Promise<void> {
    await this.request("POST", `/api/session/${id}/interrupt`, {});
  }

  async sessionDiff(id: string): Promise<string> {
    const res = await this.request<{ diff?: string } | string>("GET", `/api/session/${id}/diff`);
    return typeof res === "string" ? res : (res?.diff ?? "");
  }

  /** Files touched by the session (from the last message snapshot). */
  async sessionFiles(id: string): Promise<string[]> {
    const msgs = await this.messages(id);
    const files = new Set<string>();
    for (const m of msgs) {
      for (const f of m.snapshot?.files ?? []) files.add(f);
    }
    return [...files];
  }

  /* ---------------------------- worktrees ---------------------------- */

  async createWorktree(projectId: string, name: string): Promise<WorktreeInfo> {
    return this.request("POST", "/api/worktree", { projectID: projectId, name });
  }

  async listWorktrees(projectId: string): Promise<WorktreeInfo[]> {
    const res = await this.request<WorktreeInfo[]>("GET", `/api/worktree?projectID=${encodeURIComponent(projectId)}`);
    return res;
  }

  async removeWorktree(directory: string): Promise<void> {
    await this.request("DELETE", `/api/worktree?directory=${encodeURIComponent(directory)}`);
  }

  /* --------------------------- permissions ---------------------------- */

  /** Pending permission requests awaiting a decision. */
  async listPermissionRequests(directory?: string): Promise<PermissionRequest[]> {
    const query = directory ? `?location[directory]=${encodeURIComponent(directory)}` : "";
    const res = await this.request<{ data?: PermissionRequest[] } | PermissionRequest[]>(
      "GET",
      `/api/permission/request${query}`,
    );
    return Array.isArray(res) ? res : (res?.data ?? []);
  }

  /** Decide a pending permission request. */
  async replyPermission(
    sessionID: string,
    requestID: string,
    decision: "once" | "always" | "reject",
    message?: string,
  ): Promise<void> {
    await this.request(
      "POST",
      `/api/session/${sessionID}/permission/${requestID}/reply`,
      { decision, message },
    );
  }
}

/* ------------------------------------------------------------------ */
/* Discovery helpers                                                   */
/* ------------------------------------------------------------------ */

/** Ask the OpenCode CLI for the running server URL. */
export async function discoverServerUrl(): Promise<string> {
  const envUrl = process.env["OPENCODE_SERVER_URL"] ?? process.env["OPENCODE_BASE_URL"];
  if (envUrl) return envUrl.replace(/\/$/, "");
  try {
    const { stdout } = await execFileAsync("opencode", ["service", "status"], { timeout: 15_000 });
    const line = stdout.split("\n").map((l) => l.trim()).find((l) => l.startsWith("http"));
    if (line) return line.replace(/\/$/, "");
  } catch {
    /* fall through */
  }
  throw new Error("Unable to discover the OpenCode server URL. Set OPENCODE_SERVER_URL.");
}

/**
 * Resolve the local server password from the environment or the OpenCode
 * service config. The value never leaves this function.
 */
export async function discoverPassword(): Promise<string | undefined> {
  const fromEnv = process.env["OPENCODE_SERVER_PASSWORD"] ?? process.env["OPENCODE_API_KEY"];
  if (fromEnv) return fromEnv;
  const candidates = [
    join(homedir(), ".config", "opencode", "service.json"),
    join(homedir(), ".local", "share", "opencode", "service.json"),
  ];
  for (const file of candidates) {
    try {
      const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
      if (typeof raw["password"] === "string" && raw["password"]) return raw["password"] as string;
    } catch {
      /* try next candidate */
    }
  }
  return undefined;
}
