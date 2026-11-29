/**
 * Shared fixtures for the control-plane tests.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ProjectPlan, Task, TaskClass, RuntimeState } from "../src/types.ts";
import { DEFAULT_CONFIG, type SwarmConfig } from "../src/types.ts";

export interface TaskSpec {
  id: string;
  class?: TaskClass;
  dependsOn?: string[];
  workstreamId?: string;
  paths?: string[];
  globs?: string[];
  shared?: string[];
  owner?: string;
  agent?: string;
  priority?: number;
  verification?: string[];
  acceptanceCriteria?: string[];
}

export function makeTask(spec: TaskSpec): Task {
  return {
    id: spec.id,
    description: `Task ${spec.id}`,
    workstreamId: spec.workstreamId ?? "default",
    owner: spec.owner,
    agent: spec.agent,
    dependsOn: spec.dependsOn ?? [],
    requiredInputs: [],
    expectedOutputs: [],
    acceptanceCriteria: spec.acceptanceCriteria ?? [`ac-${spec.id}`],
    resources: {
      paths: spec.paths ?? [],
      globs: spec.globs ?? [],
      shared: spec.shared ?? [],
    },
    verification: spec.verification ?? [],
    status: "planned",
    priority: spec.priority ?? 50,
    class: spec.class ?? "implementation",
    attempts: 0,
  };
}

export function makePlan(name: string, specs: TaskSpec[], root: string): ProjectPlan {
  const tasks = specs.map(makeTask);
  const phaseNames = [...new Set(tasks.map((t) => t.workstreamId))];
  return {
    id: `prj_${name}`,
    name,
    projectId: "proj_mock",
    root,
    createdAt: Date.now(),
    phases: phaseNames.map((id) => ({ id, name: id, taskIds: tasks.filter((t) => t.workstreamId === id).map((t) => t.id) })),
    tasks,
    contracts: [],
    sharedResourceOwners: [],
  };
}

export function initialState(plan: ProjectPlan): RuntimeState {
  const tasks: RuntimeState["tasks"] = Object.create(null) as RuntimeState["tasks"];
  for (const t of plan.tasks) tasks[t.id] = { ...t };
  return {
    schemaVersion: 1,
    plan,
    workstreams: [],
    swarms: [],
    tasks,
    claims: Object.create(null) as RuntimeState["claims"],
    integration: [],
    blockers: [],
    routingDecisions: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
    epoch: 1,
  };
}

export function makeConfig(overrides: Partial<SwarmConfig> = {}): SwarmConfig {
  return { ...DEFAULT_CONFIG, ...overrides };
}

export async function makeTempDir(prefix = "swarm-test-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
