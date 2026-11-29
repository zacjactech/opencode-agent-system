import { test } from "node:test";
import assert from "node:assert/strict";

import { analyzePlan, criticalPathLengths, findCycles, sharesResource, workstreamsAreIndependent } from "../src/planner.ts";
import { makePlan, makeTempDir, cleanup } from "./helpers.ts";

test("independent frontend and backend tasks form two independent workstreams", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "split",
      [
        { id: "t1", class: "ui", workstreamId: "frontend", paths: ["src/ui/App.tsx"] },
        { id: "t2", class: "implementation", workstreamId: "backend", paths: ["src/api/server.ts"] },
        { id: "t3", class: "testing", workstreamId: "qa", paths: ["tests/api.test.ts"], dependsOn: ["t2"] },
      ],
      dir,
    );
    const analysis = analyzePlan(plan);
    assert.equal(analysis.workstreams.length, 3);
    assert.deepEqual(analysis.conflicts, []);
    assert.deepEqual(analysis.cycles, []);
    assert.deepEqual(analysis.missingDependencies, []);

    const frontend = analysis.workstreams.find((w) => w.id === "frontend");
    const backend = analysis.workstreams.find((w) => w.id === "backend");
    const qa = analysis.workstreams.find((w) => w.id === "qa");
    assert.ok(frontend && backend && qa);
    assert.ok(workstreamsAreIndependent(frontend, backend));
    // qa depends on backend, so it must not be independent.
    assert.ok(!workstreamsAreIndependent(backend, qa));
  } finally {
    await cleanup(dir);
  }
});

test("tasks sharing a file are grouped, not split across workstreams", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "shared",
      [
        { id: "a", paths: ["shared/config.ts"] },
        { id: "b", paths: ["shared/config.ts"] },
      ],
      dir,
    );
    const analysis = analyzePlan(plan);
    // With no explicit declaration, the shared resource groups them into a
    // single workstream so they cannot run concurrently.
    assert.equal(analysis.workstreams.length, 1);
    assert.equal(analysis.conflicts.length, 0);
  } finally {
    await cleanup(dir);
  }
});

test("two workstreams claiming the same resource record an ownership conflict", async () => {
  const dir = await makeTempDir();
  try {
    // Same declared workstream id keeps them apart; declare two groups but give
    // them a resource in common via the `shared` channel.
    const plan = makePlan(
      "conflict",
      [
        { id: "a", workstreamId: "ws-a", shared: ["postgres:db"] },
        { id: "b", workstreamId: "ws-b", shared: ["postgres:db"] },
      ],
      dir,
    );
    const analysis = analyzePlan(plan);
    assert.equal(analysis.conflicts.length, 1);
    assert.equal(analysis.conflicts[0]?.resource, "postgres:db");
    assert.ok(analysis.conflicts[0]?.ownerWorkstreamId);
    assert.ok(analysis.conflicts[0]?.resolution.includes("Exclusive ownership"));
  } finally {
    await cleanup(dir);
  }
});

test("dependency cycles are detected and reported", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "cycle",
      [
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["c"] },
        { id: "c", dependsOn: ["a"] },
      ],
      dir,
    );
    const cycles = findCycles(plan.tasks);
    assert.ok(cycles.length >= 1, "expected at least one cycle");
    const analysis = analyzePlan(plan);
    assert.ok(analysis.cycles.length >= 1);
  } finally {
    await cleanup(dir);
  }
});

test("missing dependencies are detected", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan("missing", [{ id: "a", dependsOn: ["ghost"] }], dir);
    const analysis = analyzePlan(plan);
    assert.deepEqual(analysis.missingDependencies, ["a -> ghost"]);
  } finally {
    await cleanup(dir);
  }
});

test("duplicate task ids are detected", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan("dupes", [{ id: "a" }, { id: "a" }], dir);
    const analysis = analyzePlan(plan);
    assert.deepEqual(analysis.duplicateTaskIds, ["a"]);
  } finally {
    await cleanup(dir);
  }
});

test("cross-workstream dependencies are recorded on the workstream", async () => {
  const dir = await makeTempDir();
  try {
    const plan = makePlan(
      "cross",
      [
        { id: "contract", workstreamId: "api", paths: ["api/openapi.json"], class: "architecture" },
        { id: "impl", workstreamId: "frontend", paths: ["ui/client.ts"], dependsOn: ["contract"], class: "ui" },
      ],
      dir,
    );
    const analysis = analyzePlan(plan);
    const frontend = analysis.workstreams.find((w) => w.id === "frontend");
    assert.deepEqual(frontend?.dependsOn, ["api"]);
  } finally {
    await cleanup(dir);
  }
});

test("critical path length reflects the longest dependency chain", () => {
  const tasks = [
    { id: "a", dependsOn: [] } as never,
    { id: "b", dependsOn: ["a"] } as never,
    { id: "c", dependsOn: ["b"] } as never,
    { id: "d", dependsOn: ["a"] } as never,
  ];
  const lengths = criticalPathLengths(tasks);
  assert.equal(lengths.get("a"), 3);
  assert.equal(lengths.get("b"), 2);
  assert.equal(lengths.get("c"), 1);
  assert.equal(lengths.get("d"), 1);
});

test("sharesResource detects exact and overlapping globs", () => {
  assert.ok(sharesResource({ paths: ["a.ts"] }, { paths: ["a.ts"] }));
  assert.ok(!sharesResource({ paths: ["a.ts"] }, { paths: ["b.ts"] }));
  assert.ok(sharesResource({ globs: ["src/**/*.ts"] }, { globs: ["src/**/*"] }));
  assert.ok(sharesResource({ shared: ["db"] }, { shared: ["db"] }));
});
