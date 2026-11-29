/**
 * Workstream planner.
 *
 * Turns a flat task list into logical workstreams by grouping tasks that
 * share resources, that share a declared workstream, or that are otherwise
 * unsafe to execute concurrently. The number of workstreams is derived from
 * the plan — never fixed.
 */

import type { ProjectPlan, ResourceScope, Task, Workstream } from "./types.ts";
import { scopeIsEmpty } from "./types.ts";
import { newId } from "./store.ts";

export interface ResourceClaim {
  resource: string;
  kind: "path" | "glob" | "shared";
  taskIds: string[];
  workstreamIds: string[];
}

export interface PlanAnalysis {
  workstreams: Workstream[];
  claims: ResourceClaim[];
  conflicts: {
    resource: string;
    kind: ResourceClaim["kind"];
    taskIds: string[];
    workstreamIds: string[];
    ownerWorkstreamId: string;
    resolution: string;
  }[];
  cycles: string[][];
  missingDependencies: string[];
  duplicateTaskIds: string[];
}

class UnionFind {
  private parent = new Map<string, string>();

  find(x: string): string {
    const p = this.parent.get(x);
    if (p === undefined) {
      this.parent.set(x, x);
      return x;
    }
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

function scopeResources(scope: ResourceScope): { resource: string; kind: ResourceClaim["kind"] }[] {
  const out: { resource: string; kind: ResourceClaim["kind"] }[] = [];
  for (const p of scope.paths ?? []) out.push({ resource: p, kind: "path" });
  for (const g of scope.globs ?? []) out.push({ resource: g, kind: "glob" });
  for (const s of scope.shared ?? []) out.push({ resource: s, kind: "shared" });
  return out;
}

/** Analyse a plan and derive its workstreams. */
export function analyzePlan(plan: ProjectPlan): PlanAnalysis {
  const tasks = plan.tasks;
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const duplicateTaskIds: string[] = [];
  const seen = new Set<string>();
  for (const t of tasks) {
    if (seen.has(t.id)) duplicateTaskIds.push(t.id);
    seen.add(t.id);
  }

  const missingDependencies: string[] = [];
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (!byId.has(d)) missingDependencies.push(`${t.id} -> ${d}`);
    }
  }

  const cycles = findCycles(tasks);

  /* ------------------------- grouping (union-find) ------------------------ */

  const uf = new UnionFind();
  for (const t of tasks) uf.find(t.id);

  // 1. Declared workstream membership.
  const declared = new Map<string, string[]>();
  for (const t of tasks) {
    if (!t.workstreamId || t.workstreamId === "default") continue;
    const list = declared.get(t.workstreamId) ?? [];
    list.push(t.id);
    declared.set(t.workstreamId, list);
  }
  for (const list of declared.values()) {
    const first = list[0];
    if (!first) continue;
    for (let i = 1; i < list.length; i++) {
      const other = list[i];
      if (other) uf.union(first, other);
    }
  }

  // 2. Shared resources — tasks that may touch the same thing must not be
  //    split across concurrently running workstreams.
  const claimIndex = new Map<string, { kind: ResourceClaim["kind"]; taskIds: string[] }>();
  for (const t of tasks) {
    for (const { resource, kind } of scopeResources(t.resources)) {
      const key = `${kind}:${resource}`;
      const entry = claimIndex.get(key) ?? { kind, taskIds: [] };
      entry.taskIds.push(t.id);
      claimIndex.set(key, entry);
    }
  }

  // A claim is *conflicting* when two differently-declared workstreams want
  // the same resource. Those tasks are deliberately NOT merged: merging would
  // hide a real coordination problem from the orchestrator.
  const conflictingClaims = new Set<string>();
  for (const [key, entry] of claimIndex) {
    const declaredIds = [
      ...new Set(
        entry.taskIds
          .map((id) => byId.get(id)?.workstreamId)
          .filter((w): w is string => !!w && w !== "default"),
      ),
    ];
    if (declaredIds.length > 1) {
      conflictingClaims.add(key);
      continue;
    }
    const first = entry.taskIds[0];
    if (!first) continue;
    for (let i = 1; i < entry.taskIds.length; i++) {
      const other = entry.taskIds[i];
      if (other) uf.union(first, other);
    }
  }

  /* ------------------------------ group tasks ---------------------------- */

  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const root = uf.find(t.id);
    const list = groups.get(root) ?? [];
    list.push(t);
    groups.set(root, list);
  }

  /* ---------------------------- build workstreams ------------------------ */

  const workstreams: Workstream[] = [];
  const groupRootToId = new Map<string, string>();

  for (const [root, members] of groups) {
    const declaredIds = [...new Set(members.map((m) => m.workstreamId).filter((w) => w && w !== "default"))];
    const id = declaredIds[0] ?? `ws_${newId("").split("_")[1] ?? root.slice(0, 8)}`;
    groupRootToId.set(root, id);

    const resources: ResourceScope = { paths: [], globs: [], shared: [] };
    const agents = new Set<string>();
    for (const m of members) {
      if (m.agent) agents.add(m.agent);
      if (m.owner) agents.add(m.owner);
      resources.paths?.push(...(m.resources.paths ?? []));
      resources.globs?.push(...(m.resources.globs ?? []));
      resources.shared?.push(...(m.resources.shared ?? []));
    }
    resources.paths = [...new Set(resources.paths ?? [])];
    resources.globs = [...new Set(resources.globs ?? [])];
    resources.shared = [...new Set(resources.shared ?? [])];

    const phase = plan.phases.find((p) => p.taskIds.some((id2) => members.some((m) => m.id === id2)))?.name;

    workstreams.push({
      id,
      name: deriveName(members, declaredIds[0]),
      projectId: plan.projectId,
      phase,
      lead: members.find((m) => m.owner)?.owner ?? members.find((m) => m.agent)?.agent,
      agents: [...agents],
      taskIds: members.map((m) => m.id),
      dependsOn: [],
      resources,
      acceptanceCriteria: [...new Set(members.flatMap((m) => m.acceptanceCriteria))],
      verification: [...new Set(members.flatMap((m) => m.verification))],
      status: "planned",
    });
  }

  // Cross-workstream dependencies.
  for (const ws of workstreams) {
    const deps = new Set<string>();
    for (const taskId of ws.taskIds) {
      const task = byId.get(taskId);
      if (!task) continue;
      for (const dep of task.dependsOn) {
        const depTask = byId.get(dep);
        if (!depTask) continue;
        const depWs = groupRootToId.get(uf.find(dep));
        if (depWs && depWs !== ws.id) deps.add(depWs);
      }
    }
    ws.dependsOn = [...deps];
  }

  /* --------------------------- ownership conflicts ---------------------- */

  const claims: ResourceClaim[] = [];
  const conflicts: PlanAnalysis["conflicts"] = [];
  for (const [key, entry] of claimIndex) {
    const workstreamIds = [...new Set(entry.taskIds.map((t) => groupRootToId.get(uf.find(t))!).filter(Boolean))];
    const claim: ResourceClaim = {
      resource: entry.kind === "path" ? key.slice("path:".length) : entry.kind === "glob" ? key.slice("glob:".length) : key.slice("shared:".length),
      kind: entry.kind,
      taskIds: entry.taskIds,
      workstreamIds,
    };
    claims.push(claim);
    if (workstreamIds.length > 1) {
      // The owner is the workstream holding the highest-priority task.
      const owner = pickOwner(entry.taskIds, byId, groupRootToId, uf);
      conflicts.push({
        resource: claim.resource,
        kind: claim.kind,
        taskIds: entry.taskIds,
        workstreamIds,
        ownerWorkstreamId: owner,
        resolution: `Exclusive ownership assigned to workstream ${owner}; other workstreams must agree an interface contract before touching this resource.`,
      });
    }
  }

  return { workstreams, claims, conflicts, cycles, missingDependencies, duplicateTaskIds };
}

function pickOwner(
  taskIds: string[],
  byId: Map<string, Task>,
  groupRootToId: Map<string, string>,
  uf: UnionFind,
): string {
  const sorted = [...taskIds].sort((a, b) => {
    const ta = byId.get(a);
    const tb = byId.get(b);
    const pa = ta?.priority ?? 0;
    const pb = tb?.priority ?? 0;
    if (pa !== pb) return pb - pa;
    return a.localeCompare(b);
  });
  const first = sorted[0];
  return (first && groupRootToId.get(uf.find(first))) ?? "";
}

function deriveName(members: Task[], declaredId?: string): string {
  if (declaredId && declaredId !== "default") {
    return declaredId.replace(/[_-]+/g, " ");
  }
  const classes = [...new Set(members.map((m) => m.class))];
  if (classes.length === 1) return `${classes[0]} workstream`;
  return `${members.length}-task workstream`;
}

/** Find cycles in the dependency graph (returns each cycle as a task-id path). */
export function findCycles(tasks: Task[]): string[][] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  const visit = (id: string): void => {
    const s = state.get(id) ?? 0;
    if (s === 1) {
      const idx = stack.indexOf(id);
      if (idx >= 0) cycles.push([...stack.slice(idx), id]);
      return;
    }
    if (s === 2) return;
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep)) visit(dep);
    }
    stack.pop();
    state.set(id, 2);
  };

  for (const t of tasks) visit(t.id);
  return cycles;
}

/**
 * Critical path: the length of the longest dependency chain *downstream* of
 * each task (distance to a sink). A task with a larger value unlocks more
 * remaining work, so it is scheduled first when concurrency is constrained.
 */
export function criticalPathLengths(tasks: Task[]): Map<string, number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const dependents = new Map<string, string[]>();
  for (const t of tasks) {
    for (const dep of t.dependsOn) {
      if (!byId.has(dep)) continue;
      const list = dependents.get(dep) ?? [];
      list.push(t.id);
      dependents.set(dep, list);
    }
  }

  const memo = new Map<string, number>();
  const visiting = new Set<string>();

  const len = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let best = 0;
    for (const kid of dependents.get(id) ?? []) best = Math.max(best, len(kid));
    visiting.delete(id);
    const value = best + 1;
    memo.set(id, value);
    return value;
  };

  for (const t of tasks) len(t.id);
  return memo;
}

export function workstreamsAreIndependent(a: Workstream, b: Workstream): boolean {
  if (a.dependsOn.includes(b.id) || b.dependsOn.includes(a.id)) return false;
  if (sharesResource(a.resources, b.resources)) return false;
  return true;
}

export function sharesResource(a: ResourceScope, b: ResourceScope): boolean {
  if (scopeIsEmpty(a) || scopeIsEmpty(b)) return false;
  const aPaths = new Set(a.paths ?? []);
  const bPaths = new Set(b.paths ?? []);
  for (const p of aPaths) if (bPaths.has(p)) return true;
  const aShared = new Set(a.shared ?? []);
  const bShared = new Set(b.shared ?? []);
  for (const s of aShared) if (bShared.has(s)) return true;
  const aGlobs = a.globs ?? [];
  const bGlobs = b.globs ?? [];
  for (const g of aGlobs) {
    for (const h of bGlobs) {
      if (globOverlap(g, h)) return true;
    }
  }
  return false;
}

/** Very small glob overlap check (prefix / suffix / literal equality). */
export function globOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  const aFixed = a.replace(/\*.*$/, "");
  const bFixed = b.replace(/\*.*$/, "");
  if (aFixed && bFixed) {
    if (aFixed.startsWith(bFixed) || bFixed.startsWith(aFixed)) return true;
  }
  return false;
}
