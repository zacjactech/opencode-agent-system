import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SwarmManager, classifyProviderError, extractResetTime, dominantClass } from "../src/swarm.ts";
import { InterSessionBus } from "../src/iscp.ts";
import { ModelRouter } from "../src/router.ts";
import { SwarmStore } from "../src/store.ts";
import { analyzePlan } from "../src/planner.ts";
import { makeConfig, makePlan, initialState, makeTempDir, cleanup } from "./helpers.ts";
import { MockOpenCodeClient, MOCK_FREE_MODELS, MOCK_ALL_MODELS } from "./mock.ts";

async function withManager(
  fn: (ctx: {
    manager: SwarmManager;
    router: ModelRouter;
    store: SwarmStore;
    client: MockOpenCodeClient;
    dir: string;
    root: string;
    bus?: InterSessionBus;
  }) => Promise<void>,
  planSpecs: Parameters<typeof makePlan>[1],
  configOverrides: Partial<ReturnType<typeof makeConfig>> = {},
  mockOptions: ConstructorParameters<typeof MockOpenCodeClient>[0] = {},
  enableBus = false,
): Promise<void> {
  const dir = await makeTempDir("swarm-mgr-");
  const root = join(dir, "project");
  try {
    const plan = makePlan("manager", planSpecs, root);
    const state = initialState(plan);
    const analysis = analyzePlan(plan);
    state.workstreams = analysis.workstreams;
    const store = new SwarmStore(root, ".opencode-swarm", "proj_mock");
    await store.init();
    const client = new MockOpenCodeClient(mockOptions, store.stateDir);
    const router = new ModelRouter(client, store.stateDir);
    await router.load();
    const config = makeConfig({ useWorktrees: false, ...configOverrides });
    const bus = enableBus ? new InterSessionBus(client, store.stateDir, "proj_mock") : undefined;
    const manager = new SwarmManager({ client, router, store, config, opencodeProjectId: "proj_mock", bus });
    await fn({ manager, router, store, client, dir: store.stateDir, root, bus });
  } finally {
    await cleanup(dir);
  }
}

test("planSwarms creates exactly one swarm per workstream (dynamic count)", async () => {
  await withManager(
    async ({ manager, store }) => {
      const plan = makePlan(
        "dyn",
        [
          { id: "a", workstreamId: "ws-a", paths: ["a.ts"] },
          { id: "b", workstreamId: "ws-b", paths: ["b.ts"] },
          { id: "c", workstreamId: "ws-c", paths: ["c.ts"] },
        ],
        store.stateDir,
      );
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      assert.equal(swarms.length, 3);
      assert.equal(new Set(swarms.map((s) => s.id)).size, 3, "swarm ids must be unique");
      assert.ok(swarms.every((s) => s.lead));
      assert.ok(swarms.every((s) => s.agents.includes("swarm-lead")));
      // Planning twice must not duplicate swarms.
      state.swarms = swarms;
      const again = manager.planSwarms(state, analysis);
      assert.equal(again.length, 3);
      assert.deepEqual(again.map((s) => s.id), swarms.map((s) => s.id));
    },
    [],
  );
});

test("startSwarm creates a session with the lead agent, metadata, model and a brief", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("start", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      const ws = state.workstreams[0]!;
      const { decision } = await manager.startSwarm(state, ws, swarm);

      assert.ok(swarm.sessionId, "session must be created");
      assert.equal(decision.free, true, "first choice must be a free model");
      const session = client.sessions.get(swarm.sessionId!);
      assert.equal(session?.agent, "swarm-lead");
      assert.equal(session?.metadata["swarmId"], swarm.id);
      assert.equal(session?.metadata["role"], "swarm-lead");

      const brief = await store.readSwarmBrief(swarm.id);
      assert.ok(brief, "brief must be written");
      assert.match(brief!, /Swarm brief/);
      assert.match(brief!, /File and resource ownership/);
      assert.match(brief!, /Reporting protocol/);
      assert.match(brief!, /src\/a\.ts/);
      assert.match(brief!, /Never overwrite another swarm/);
    },
    [],
  );
});

test("startSwarm blocks instead of launching when no model is routable", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("no-route", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      const ws = state.workstreams[0]!;

      const { decision } = await manager.startSwarm(state, ws, swarm);

      assert.equal(decision.available, false);
      assert.equal(decision.selected, undefined);
      assert.equal(swarm.sessionId, undefined, "no session may be created on an unroutable model");
      assert.equal(swarm.status, "blocked");
      assert.equal(ws.status, "blocked");
      assert.equal(client.sessions.size, 0);
      assert.ok(swarm.blockers.length > 0);
    },
    [],
    {},
    { models: [], agents: [] },
  );
});

test("closeSwarm never completes a workstream with unfinished tasks", async () => {
  await withManager(
    async ({ manager, store }) => {
      const plan = makePlan(
        "close-gate",
        [
          { id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] },
          { id: "b", workstreamId: "ws-a", paths: ["src/b.ts"] },
        ],
        store.stateDir,
      );
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      state.swarms = manager.planSwarms(state, analysis);
      const swarm = state.swarms[0]!;
      const ws = state.workstreams[0]!;

      await manager.closeSwarm(state, swarm, []);
      assert.notEqual(ws.status, "completed", "one unfinished task must keep the workstream open");

      state.tasks["a"]!.status = "completed";
      state.tasks["b"]!.status = "cancelled";
      await manager.closeSwarm(state, swarm, []);
      assert.equal(ws.status, "completed", "terminal tasks and a closed swarm allow completion");
    },
    [],
  );
});

test("startSwarm creates an isolated worktree when configured", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("wt", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      await manager.startSwarm(state, state.workstreams[0]!, swarms[0]!);
      assert.equal(client.worktrees.size, 1);
      const dir = [...client.worktrees.keys()][0]!;
      assert.match(dir, /swarm-ws-a/);
      assert.equal(swarms[0]!.worktree, dir);
    },
    [],
    { useWorktrees: true },
  );
});

test("monitor collects progress reports published by the swarm lead", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("mon", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      state.swarms = swarms;
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);
      client.setBehaviour(swarm.sessionId!, {
        report: { status: "running", completedTasks: ["a"], filesModified: ["src/a.ts"] },
      });
      await client.prompt(swarm.sessionId!, "continue");
      await manager.monitor(state);

      assert.equal(swarm.reports.length, 1);
      assert.deepEqual(swarm.reports[0]?.completedTasks, ["a"]);
      assert.deepEqual(swarm.reports[0]?.filesModified, ["src/a.ts"]);
      assert.equal(swarm.status, "running");
    },
    [],
  );
});

test("collectHandoff picks up the handoff written by the swarm lead", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("ho", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      client.setBehaviour(client.sessions.keys().next().value!, {
        handoff: { after: 0, summary: "API built", filesModified: ["src/a.ts"] },
      });
      await client.prompt(swarm.sessionId!, "finish");
      const handoff = await manager.collectHandoff(swarm);
      assert.ok(handoff, "handoff must be collected");
      assert.equal(handoff!.summary, "API built");
      const onDisk = await store.readSwarmHandoff(swarm.id);
      assert.equal(onDisk?.summary, "API built");
    },
    [],
  );
});

test("a quota-exhausted free model escalates to paid and the session resumes", async () => {
  await withManager(
    async ({ manager, router, store, client }) => {
      const plan = makePlan("esc", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);
      const sessionId = swarm.sessionId!;

      // Exhaust every free model's quota so paid fallback is the only option.
      for (const m of MOCK_FREE_MODELS) {
        await router.recordFailure({ providerID: m.providerID, id: m.id }, "quota_exhausted");
      }

      await manager.handleFailure(state, swarm, { message: "429 quota_exceeded: insufficient quota" });

      assert.ok(swarm.escalatedModel, "swarm must record the escalation");
      assert.equal(swarm.escalatedModel!.providerID, "opencode-go");
      assert.equal(swarm.model, swarm.escalatedModel);
      assert.ok(swarm.escalationReason);
      assert.equal(client.sessionModel(sessionId)?.providerID, "opencode-go");
      assert.equal(swarm.resumes, 1);

      // Context survives: the session is resumed, not recreated.
      assert.equal(client.sessions.size, 1);
      const prompts = client.sessionPrompts(sessionId);
      assert.ok(prompts >= 2, "a resume prompt must be sent");

      const decisions = await store.readSwarmReports(swarm.id);
      assert.deepEqual(decisions, []);
      const decisionsPath = `${store.stateDir}/model-decisions.jsonl`;
      const raw = await readFile(decisionsPath, "utf8");
      assert.match(raw, /paid-fallback|paid-escalation|free-unavailable/);
    },
    [],
  );
});

test("a transient network failure does not switch the model", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("net", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);
      const sessionId = swarm.sessionId!;
      const before = client.sessionModel(sessionId);

      await manager.handleFailure(state, swarm, { message: "ECONNRESET: socket hang up" });

      assert.equal(swarm.escalatedModel, undefined, "network failure must not escalate");
      assert.deepEqual(client.sessionModel(sessionId), before);
      assert.equal(swarm.resumes, 0);
    },
    [],
  );
});

test("a swarm that exhausts its retries is marked failed with a blocker", async () => {
  await withManager(
    async ({ manager, store }) => {
      const plan = makePlan("fail", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      swarm.resumes = 2;
      await manager.handleFailure(state, swarm, { message: "429 rate limited" });

      assert.equal(swarm.status, "failed");
      assert.equal(swarm.blockers.length, 1);
      assert.equal(swarm.blockers[0]?.needsDecision, true);
      assert.match(swarm.blockers[0]?.detail ?? "", /rate_limited/);
    },
    [],
    { maxRetries: 2 },
  );
});

test("detectFailure reports the provider error from the last assistant message", async () => {
  await withManager(
    async ({ manager, client }) => {
      const plan = makePlan("df", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], "unused");
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      client.setBehaviour(client.sessions.keys().next().value!, {
        fail: { count: 10, status: 429, body: "rate limited", message: "429 rate limit exceeded" },
      });
      await client.prompt(swarm.sessionId!, "go");
      const failure = await manager.detectFailure(swarm);
      assert.ok(failure, "failure must be detected");
      assert.match(failure!.message, /rate limit/);
    },
    [],
  );
});

test("classifyProviderError maps provider strings onto the failure taxonomy", () => {
  assert.equal(classifyProviderError("429 insufficient_quota"), "quota_exhausted");
  assert.equal(classifyProviderError("429 rate limit exceeded"), "rate_limited");
  assert.equal(classifyProviderError("401 unauthorized"), "auth_error");
  assert.equal(classifyProviderError("context_length_exceeded"), "context_overflow");
  assert.equal(classifyProviderError("model gpt-x not found"), "invalid_model");
  assert.equal(classifyProviderError("ECONNREFUSED"), "network_error");
  assert.equal(classifyProviderError("503 service unavailable"), "provider_outage");
  assert.equal(classifyProviderError("something odd"), "unknown");
});

test("extractResetTime reads provider-reported reset information", () => {
  assert.ok(extractResetTime("quota resets at 2026-11-16T00:00:00Z"));
  assert.ok(extractResetTime("resets_at=1794787200000"));
  assert.ok(extractResetTime("try again in 42 seconds"));
  assert.equal(extractResetTime("no timing here"), undefined);
});

test("dominantClass picks the most common task class", () => {
  const tasks = [
    { id: "a", class: "implementation" } as never,
    { id: "b", class: "implementation" } as never,
    { id: "c", class: "docs" } as never,
  ];
  assert.equal(dominantClass(tasks), "implementation");
  assert.equal(dominantClass([]), "general");
});

test("worktree isolation keeps two workstreams on separate directories", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan(
        "iso",
        [
          { id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] },
          { id: "b", workstreamId: "ws-b", paths: ["src/b.ts"] },
        ],
        store.stateDir,
      );
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      await manager.startSwarm(state, state.workstreams[0]!, swarms[0]!);
      await manager.startSwarm(state, state.workstreams[1]!, swarms[1]!);
      const dirs = [...client.worktrees.keys()];
      assert.equal(dirs.length, 2);
      assert.notEqual(dirs[0], dirs[1]);
      assert.match(dirs[0]!, /swarm-ws-a/);
      assert.match(dirs[1]!, /swarm-ws-b/);
    },
    [],
    { useWorktrees: true },
  );
});

test("an interrupted session is detected as an interruption, not a model failure", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("int", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      state.swarms = swarms;
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      // A healthy session is not interrupted.
      assert.equal(await manager.detectInterruption(swarm), false);

      // Simulate the process being killed mid-run.
      client.simulateInterruption(swarm.sessionId!);
      assert.equal(await manager.detectInterruption(swarm), true);
    },
    [],
  );
});

test("an interrupted session is resumed from persisted state, not restarted", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("res", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      state.swarms = swarms;
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      // The lead published a progress report before being interrupted.
      await store.writeSwarmReport(swarm.id, {
        swarmId: swarm.id,
        status: "running",
        completedTasks: ["a"],
        activeTasks: [],
        upcomingTasks: [],
        filesModified: ["src/a.ts"],
        interfacesChanged: [],
        testsExecuted: [],
        testResults: [],
        blockers: [],
        decisionsNeeded: [],
        remainingEstimate: "1h",
        at: Date.now(),
      });
      const previousSession = swarm.sessionId!;
      client.simulateInterruption(previousSession);

      await manager.monitor(state);

      assert.notEqual(swarm.sessionId, previousSession, "a fresh session must be created");
      assert.equal(swarm.resumes, 1);
      assert.equal(client.sessions.size, 2, "the dead session record is preserved");
      const resumed = client.sessions.get(swarm.sessionId!)!;
      assert.equal(resumed.metadata["resumedFrom"], previousSession);
      assert.equal(resumed.agent, "swarm-lead");
      assert.equal(resumed.model.providerID, swarm.model?.providerID);
      assert.equal(resumed.location?.directory, state.workstreams[0]?.worktree ?? state.plan.root);

      // The resume prompt must reference the recovered state, not start over.
      const texts = [...client.sessions.values()].map((s) =>
        s.messages.filter((m) => m.type === "user").map((m) => m.text ?? "").join("\n"),
      );
      const resumeText = texts[texts.length - 1] ?? "";
      assert.match(resumeText, /Recovered from persisted state/);
      assert.match(resumeText, /1 progress report/);
      assert.match(resumeText, /Do not redo tasks already recorded/);

      const decisions = await readFile(`${store.stateDir}/decisions.jsonl`, "utf8");
      assert.match(decisions, /swarm\.session\.resumed/);
      assert.match(decisions, /"resumeCount":1/);
    },
    [],
  );
});

test("a resumed session receives the rotated ISCP token in its brief", async () => {
  await withManager(
    async ({ manager, store, client, bus }) => {
      assert.ok(bus, "the bus must be enabled for this regression");
      const plan = makePlan("resume-token", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      state.swarms = swarms;
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      const firstSession = swarm.sessionId!;
      const firstToken = bus.sessions().find((s) => s.sessionId === firstSession)?.authToken;
      assert.ok(firstToken, "the first registration must issue a token");
      assert.match((await store.readSwarmBrief(swarm.id)) ?? "", new RegExp(firstToken));

      client.simulateInterruption(firstSession);
      await manager.monitor(state);

      const secondToken = bus.sessions().find((s) => s.sessionId === swarm.sessionId)?.authToken;
      assert.ok(secondToken, "the resumed session must be registered");
      assert.notEqual(secondToken, firstToken, "a fresh session gets a fresh credential");
      const brief = (await store.readSwarmBrief(swarm.id)) ?? "";
      assert.match(brief, new RegExp(secondToken));
      assert.doesNotMatch(brief, new RegExp(firstToken));
      const resumeText = client.sessions.get(swarm.sessionId!)!.messages
        .filter((m) => m.type === "user")
        .map((m) => m.text ?? "")
        .join("\n");
      assert.match(resumeText, new RegExp(secondToken));
    },
    [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }],
    {},
    {},
    true,
  );
});

test("repeated interruptions exhaust recovery and fail the swarm", async () => {
  await withManager(
    async ({ manager, store, client }) => {
      const plan = makePlan("rep", [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }], store.stateDir);
      const state = initialState(plan);
      const analysis = analyzePlan(plan);
      state.workstreams = analysis.workstreams;
      const swarms = manager.planSwarms(state, analysis);
      state.swarms = swarms;
      const swarm = swarms[0]!;
      await manager.startSwarm(state, state.workstreams[0]!, swarm);

      // Drive the recovery loop until the retry budget is gone.
      for (let i = 0; i < 5 && swarm.status === "running"; i++) {
        client.simulateInterruption(swarm.sessionId!);
        await manager.monitor(state);
      }

      assert.equal(swarm.status, "failed");
      assert.equal(swarm.blockers.length, 1);
      assert.equal(swarm.blockers[0]?.title, "Session interrupted repeatedly");
      assert.equal(swarm.blockers[0]?.needsDecision, true);
      assert.ok(swarm.resumes >= 2, `resumes=${swarm.resumes}`);
    },
    [],
    { maxRetries: 2 },
  );
});
