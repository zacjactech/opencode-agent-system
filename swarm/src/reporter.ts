/**
 * Project execution report.
 *
 * Produces the complete, evidence-backed record of how a project was executed:
 * workstreams, tasks, models used, escalations, conflicts, integration
 * results and verification evidence.
 */

import type { RuntimeState } from "./types.ts";
import { modelKey } from "./types.ts";
import { redactMessageContent } from "./iscp.ts";

/** Escape table cells and strip credentials from agent-controlled text. */
function cell(value: unknown): string {
  return redactMessageContent(String(value ?? "—"))
    .replace(/\r?\n/g, " ")
    .replace(/\|/g, "\\|");
}

/** Strip credentials from free-form prose (handoff summaries, blockers, etc.). */
function text(value: unknown): string {
  return redactMessageContent(String(value ?? "")).replace(/\r?\n/g, " ");
}

export function renderProjectReport(state: RuntimeState): string {
  const lines: string[] = [];
  const counts = countBy(Object.values(state.tasks).map((t) => t.status));

  lines.push(`# Project execution report — ${cell(state.plan.name)}`);
  lines.push("");
  lines.push(`- **Project id**: \`${cell(state.plan.id)}\``);
  lines.push(`- **OpenCode project id**: \`${cell(state.plan.projectId)}\``);
  lines.push(`- **Root**: \`${cell(state.plan.root)}\``);
  lines.push(`- **Started**: ${new Date(state.startedAt).toISOString()}`);
  lines.push(`- **Updated**: ${new Date(state.updatedAt).toISOString()}`);
  lines.push(`- **Epoch**: ${state.epoch}`);
  lines.push("");

  lines.push("## Task outcomes");
  lines.push("");
  lines.push("| Status | Count |");
  lines.push("|---|---|");
  for (const [status, count] of Object.entries(counts)) lines.push(`| ${status} | ${count} |`);
  lines.push("");

  lines.push("## Workstreams");
  lines.push("");
  lines.push("| Workstream | Swarm | Session | Lead | Status | Model | Worktree | Tasks |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const ws of state.workstreams) {
    const swarm = state.swarms.find((s) => s.workstreamId === ws.id);
    lines.push(
      `| ${cell(ws.name)} (\`${cell(ws.id)}\`) | ${swarm ? `\`${cell(swarm.id)}\`` : "—"} | ${swarm?.sessionId ? `\`${cell(swarm.sessionId)}\`` : "—"} | ` +
        `${cell(ws.lead)} | ${cell(ws.status)} | ${ws.model ? `\`${cell(modelKey(ws.model))}\`` : "—"} | ` +
        `${ws.worktree ? `\`${cell(ws.worktree)}\`` : "—"} | ${ws.taskIds.length} |`,
    );
  }
  lines.push("");

  lines.push("## Tasks");
  lines.push("");
  lines.push("| Task | Workstream | Owner | Class | Status | Attempts | Evidence |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const task of Object.values(state.tasks)) {
    lines.push(
      `| \`${cell(task.id)}\` | ${cell(task.workstreamId)} | ${cell(task.owner)} | ${cell(task.class)} | ${cell(task.status)} | ` +
        `${task.attempts} | ${(task.evidence ?? []).length} |`,
    );
  }
  lines.push("");

  lines.push("## Model routing decisions");
  lines.push("");
  if (state.routingDecisions.length === 0) {
    lines.push("_No routing decisions recorded._");
  } else {
    lines.push("| At | Target | Selected | Tier | Reason | Detail |");
    lines.push("|---|---|---|---|---|---|");
    for (const d of state.routingDecisions) {
      lines.push(
        `| ${new Date(d.at).toISOString()} | ${cell(d.taskId ?? d.swarmId)} | ` +
          `${d.selected ? `\`${modelKey(d.selected)}\`` : "—"} | ` +
          `${d.available === false ? "unavailable" : d.free ? "free" : "paid"} | ${cell(d.reason)} | ${cell(d.detail)} |`,
      );
    }
  }
  lines.push("");

  const escalations = state.swarms.filter((s) => s.escalatedModel);
  lines.push("## Model escalations");
  lines.push("");
  if (escalations.length === 0) {
    lines.push("_No model escalations occurred._");
  } else {
    for (const s of escalations) {
      lines.push(`- \`${cell(s.id)}\`: → \`${cell(modelKey(s.escalatedModel!))}\` — ${cell(s.escalationReason)}`);
    }
  }
  lines.push("");

  lines.push("## Integration");
  lines.push("");
  if (state.integration.length === 0) {
    lines.push("_No integration records._");
  } else {
    lines.push("| Swarm | Status | Overlaps | Dependency changes | Commands | Detail |");
    lines.push("|---|---|---|---|---|---|");
    for (const r of state.integration) {
      lines.push(
        `| \`${cell(r.swarmId)}\` | ${cell(r.status)} | ${r.overlappingFiles.length} | ${cell(r.dependencyChanges.join(", "))} | ` +
          `${cell(r.commandsRun.map((c) => `${c.command}:${c.exitCode}`).join(", "))} | ${cell(r.detail)} |`,
      );
    }
  }
  lines.push("");

  lines.push("## Blockers");
  lines.push("");
  const blockers = [
    ...state.blockers,
    ...state.swarms.flatMap((s) => s.blockers),
    ...Object.values(state.tasks).flatMap((t) => t.blockers ?? []),
  ];
  if (blockers.length === 0) {
    lines.push("_No blockers._");
  } else {
    for (const b of blockers) {
      lines.push(`- **${text(b.title)}**${b.owner ? ` (owner: ${text(b.owner)})` : ""}: ${text(b.detail)}`);
    }
  }
  lines.push("");

  lines.push("## Swarms");
  lines.push("");
  for (const swarm of state.swarms) {
    lines.push(`### ${text(swarm.name)} (\`${cell(swarm.id)}\`)`);
    lines.push("");
    lines.push(`- Status: **${text(swarm.status)}**`);
    lines.push(`- Lead: ${text(swarm.lead)}`);
    lines.push(`- Session: ${swarm.sessionId ? `\`${cell(swarm.sessionId)}\`` : "—"}`);
    lines.push(`- Model: ${swarm.model ? `\`${cell(modelKey(swarm.model))}\`` : "—"}`);
    lines.push(`- Worktree: ${swarm.worktree ? `\`${cell(swarm.worktree)}\`` : "—"}`);
    lines.push(`- Reports published: ${swarm.reports.length}`);
    lines.push(`- Verified: ${swarm.verified ? "yes" : "no"}`);
    if (swarm.handoff) {
      lines.push(`- Handoff summary: ${text(swarm.handoff.summary)}`);
    }
    lines.push("");
  }

  const complete = Object.values(state.tasks).every((t) => t.status === "completed");
  lines.push("## Verdict");
  lines.push("");
  lines.push(
    complete
      ? "All planned tasks reached the completed state with recorded evidence."
      : "Not all tasks completed — see the task outcomes table above.",
  );
  lines.push("");
  return lines.join("\n");
}

function countBy(values: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}
