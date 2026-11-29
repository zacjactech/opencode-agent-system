import { test } from "node:test";
import assert from "node:assert/strict";

import { renderProjectReport } from "../src/reporter.ts";
import { analyzePlan } from "../src/planner.ts";
import type { SwarmRuntime } from "../src/types.ts";
import { initialState, makePlan } from "./helpers.ts";

test("report redacts agent-controlled handoff and blocker text", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  const plan = makePlan(
    "leaky",
    [{ id: "a", workstreamId: "ws-a", paths: ["src/a.ts"] }],
    "/tmp/report-project",
  );
  const state = initialState(plan);
  state.workstreams = analyzePlan(plan).workstreams;

  const swarm: SwarmRuntime = {
    id: "swm-a",
    workstreamId: "ws-a",
    name: "a",
    projectId: plan.projectId,
    sessionId: "ses_a",
    lead: "swarm-lead",
    agents: ["swarm-lead"],
    status: "review",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    reports: [],
    blockers: [],
    verified: false,
    resumes: 0,
    handoff: {
      swarmId: "swm-a",
      workstreamId: "ws-a",
      sessionId: "ses_a",
      status: "completed",
      summary: `handoff contains --token ${secret}`,
      completedTasks: ["a"],
      filesModified: ["src/a.ts"],
      interfacesChanged: [],
      contracts: [],
      testsExecuted: [],
      testResults: [],
      evidence: [],
      blockers: [],
      deviations: [],
      nextAction: "integrate",
      completedAt: Date.now(),
    },
  };
  state.swarms.push(swarm);
  state.blockers.push({
    id: "blk_leak",
    title: `API_KEY=${secret}`,
    detail: `authorization: Bearer ${secret} | multiline\nextra`,
    needsDecision: true,
    raisedAt: Date.now(),
  });

  const report = renderProjectReport(state);
  assert.equal(report.includes(secret), false, "credential-like text must never reach the report");
  assert.match(report, /Handoff summary:.*<redacted>/);
  assert.match(report, /\*\*API_KEY=<redacted>\*\*/);
  assert.match(report, /authorization: <redacted>/);
  assert.equal(report.includes("extra"), true, "redaction must not erase the whole report");
});
