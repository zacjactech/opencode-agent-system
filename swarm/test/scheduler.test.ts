import { test } from "node:test";
import assert from "node:assert/strict";

import { Scheduler } from "../src/scheduler.ts";
import { analyzePlan } from "../src/planner.ts";
import { makeConfig, makePlan, initialState, makeTempDir, cleanup } from "./helpers.ts";

test("independent tasks are all ready immediately", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "independent",
      [
        { id: "a", workstreamId: "ws-a", paths: ["a.ts"] },
        { id: "b", workstreamId: "ws-b", paths: ["b.ts"] },
        { id: "c", workstreamId: "ws-c", paths: ["c.ts"] },
      ],
      dir,
    );
    const state = initialState(plan);
    const scheduler = new Scheduler(state, makeConfig());
    const ready = scheduler.readyTasks();
    assert.equal(ready.length, 3, "all independent tasks must be runnable at once");
  } finally {
    await cleanup(dir);
  }
});

test("a dependent task is not ready until its prerequisite completes", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "chain",
      [
        { id: "a", workstreamId: "ws-a", paths: ["a.ts"] },
        { id: "b", workstreamId: "ws-b", paths: ["b.ts"], dependsOn: ["a"] },
      ],
      dir,
    );
    const state = initialState(plan);
    const scheduler = new Scheduler(state, makeConfig());
    assert.deepEqual(scheduler.readyTasks().map((r) => r.task.id), ["a"]);

    scheduler.claim("a", "agent-a", "swm_1");
    scheduler.complete("a", [{ kind: "test", source: "pnpm test", detail: "ok", at: Date.now() }]);
    assert.deepEqual(scheduler.readyTasks().map((r) => r.task.id), ["b"]);
  } finally {
    await cleanup(dir);
  }
});

test("critical-path tasks are scheduled first when resources are constrained", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "priority",
      [
        { id: "root", workstreamId: "ws-root", paths: ["root.ts"] },
        { id: "chain1", workstreamId: "ws-root", paths: ["chain1.ts"], dependsOn: ["root"] },
        { id: "chain2", workstreamId: "ws-root", paths: ["chain2.ts"], dependsOn: ["chain1"] },
        { id: "leaf", workstreamId: "ws-other", paths: ["leaf.ts"], priority: 99 },
      ],
      dir,
    );
    const state = initialState(plan);
    const scheduler = new Scheduler(state, makeConfig());
    const ready = scheduler.readyTasks();
    // `root` starts the longest chain, so it wins over the high-priority leaf.
    assert.equal(ready[0]?.task.id, "root");
  } finally {
    await cleanup(dir);
  }
});

test("claiming a task prevents duplicate execution", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan("claim", [{ id: "a", workstreamId: "ws-a", paths: ["a.ts"] }], dir);
    const state = initialState(plan);
    const scheduler = new Scheduler(state, makeConfig());
    assert.equal(scheduler.claim("a", "agent-a", "swm_1"), true);
    assert.equal(scheduler.claim("a", "agent-b", "swm_2"), false, "second claim must be refused");
    assert.equal(scheduler.readyTasks().length, 0);
    assert.equal(state.tasks["a"]?.status, "running");
  } finally {
    await cleanup(dir);
  }
});

test("concurrency limits gate session creation", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "limits",
      [
        { id: "a", workstreamId: "ws-a", paths: ["a.ts"] },
        { id: "b", workstreamId: "ws-b", paths: ["b.ts"] },
        { id: "c", workstreamId: "ws-c", paths: ["c.ts"] },
      ],
      dir,
    );
    const state = initialState(plan);
    const config = makeConfig({ maxConcurrentSessions: 2, maxConcurrentSessionsPerProject: 1 });
    const scheduler = new Scheduler(state, config);

    assert.equal(scheduler.canStartSession("proj").ok, true);
    state.swarms.push({
      id: "s1", workstreamId: "ws-a", name: "a", projectId: "proj", lead: "l", agents: [],
      status: "running", createdAt: Date.now(), updatedAt: Date.now(), reports: [], blockers: [], verified: false, resumes: 0,
    });
    // Per-project limit of 1 blocks immediately.
    assert.equal(scheduler.canStartSession("proj").ok, false);
    assert.match(scheduler.canStartSession("proj").reason ?? "", /per-project/);
    // A different project is unaffected.
    assert.equal(scheduler.canStartSession("proj-other").ok, true);
  } finally {
    await cleanup(dir);
  }
});

test("a failed task does not unblock its dependents", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "failure",
      [
        { id: "a", workstreamId: "ws-a", paths: ["a.ts"] },
        { id: "b", workstreamId: "ws-b", paths: ["b.ts"], dependsOn: ["a"] },
      ],
      dir,
    );
    const state = initialState(plan);
    const scheduler = new Scheduler(state, makeConfig());
    scheduler.claim("a", "agent-a", "swm_1");
    scheduler.fail("a", "provider error");
    assert.deepEqual(scheduler.readyTasks().map((r) => r.task.id), []);
    assert.equal(state.tasks["b"]?.status, "planned");
  } finally {
    await cleanup(dir);
  }
});

test("workstream readiness is derived from its own tasks", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "readiness",
      [
        { id: "a", workstreamId: "ws-a", paths: ["a.ts"] },
        { id: "b", workstreamId: "ws-b", paths: ["b.ts"], dependsOn: ["a"] },
      ],
      dir,
    );
    const state = initialState(plan);
    const analysis = analyzePlan(plan);
    state.workstreams = analysis.workstreams;
    const scheduler = new Scheduler(state, makeConfig());
    assert.deepEqual(scheduler.readyWorkstreams(), ["ws-a"]);
    scheduler.claim("a", "agent-a", "swm_1");
    scheduler.complete("a");
    assert.ok(scheduler.readyWorkstreams().includes("ws-b"));
  } finally {
    await cleanup(dir);
  }
});
