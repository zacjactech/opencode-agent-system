import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ModelRouter, isFreeModel, suitability, estimateContext } from "../src/router.ts";
import type { ModelInfo } from "../src/types.ts";
import { MockOpenCodeClient, MOCK_ALL_MODELS } from "./mock.ts";

async function withRouter(
  fn: (router: ModelRouter, client: MockOpenCodeClient) => Promise<void>,
  options: ConstructorParameters<typeof ModelRouter>[2] = {},
  mock: ConstructorParameters<typeof MockOpenCodeClient>[0] = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "swarm-router-"));
  try {
    const client = new MockOpenCodeClient(mock, dir);
    const router = new ModelRouter(client, dir, options);
    await router.load();
    await fn(router, client);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const implTask = {
  id: "t1",
  class: "implementation" as const,
  acceptanceCriteria: ["works"],
  verification: ["pnpm test"],
  agent: undefined as string | undefined,
};

test("free models are classified by zero cost", () => {
  assert.equal(isFreeModel({ id: "f", providerID: "p", cost: [{ input: 0, output: 0 }] }), true);
  assert.equal(isFreeModel({ id: "p", providerID: "p", cost: [{ input: 1, output: 1 }] }), false);
  assert.equal(isFreeModel({ id: "x", providerID: "p", cost: [] }), false);
});

test("suitability excludes models without tool support for tool-using classes", () => {
  const noTools: ModelInfo = {
    id: "no-tools",
    providerID: "p",
    type: "chat",
    status: "active",
    enabled: true,
    cost: [{ input: 0, output: 0 }],
    limit: { context: 100_000, output: 1000 },
    capabilities: { tools: false, input: ["text"], output: ["text"] },
    variants: [],
  };
  assert.equal(suitability(noTools, "implementation"), 0);
  assert.equal(suitability(noTools, "architecture"), 0);
  const withTools: ModelInfo = { ...noTools, id: "with-tools", capabilities: { tools: true, input: ["text"], output: ["text"] } };
  assert.ok(suitability(withTools, "implementation") > 0, "a tool-capable model must be usable");
});

test("a model with too little context is rejected", () => {
  const small: ModelInfo = {
    id: "small",
    providerID: "p",
    type: "chat",
    status: "active",
    enabled: true,
    cost: [{ input: 0, output: 0 }],
    limit: { context: 8_000, output: 1000 },
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    variants: [],
  };
  assert.equal(suitability(small, "implementation", 64_000), 0);
});

test("free-first: a suitable free model is chosen over any paid model", async () => {
  await withRouter(async (router) => {
    const decision = await router.route(implTask);
    assert.equal(decision.free, true, "expected a free model");
    assert.ok(["free-model-a", "free-model-b"].includes(decision.selected?.id ?? ""));
    assert.ok(["free-preferred", "agent-preference", "free-alt"].includes(decision.reason));
  });
});

test("agent preference wins when the preferred model is free and usable", async () => {
  await withRouter(
    async (router) => {
      const decision = await router.route(implTask, { agent: "swarm-lead" });
      assert.equal(decision.free, true);
      assert.equal(decision.selected?.id, "free-model-a");
      assert.equal(decision.reason, "agent-preference");
    },
    {},
    {
      agents: [
        { name: "swarm-lead", mode: "primary", model: "opencode/free-model-a" },
        { name: "backend-engineer", mode: "subagent", model: "opencode-go/deepseek-v4.1-flash" },
      ],
    },
  );
});

test("a rate-limited free model falls back to another free model, not to paid", async () => {
  await withRouter(async (router) => {
    await router.recordFailure({ providerID: "opencode", id: "free-model-b" }, "rate_limited");
    const decision = await router.route(implTask, { preferredModel: { providerID: "opencode", id: "free-model-b" } });
    assert.equal(decision.free, true, "must stay on a free model");
    assert.equal(decision.selected?.id, "free-model-a");
    assert.equal(decision.reason, "free-alt");
    assert.ok(decision.rejected.some((r) => r.model.id === "free-model-b"));
  });
});

test("a rate-limited free model does not justify paid spend on its own", async () => {
  await withRouter(async (router) => {
    const outcome = await router.recordFailure({ providerID: "opencode", id: "free-model-a" }, "rate_limited");
    assert.equal(outcome.escalate, false, "rate limiting must not trigger paid escalation");
    assert.ok(outcome.cooldownUntil);
    const blocked = router.blockedModels();
    assert.ok(blocked.some((b) => b.model.id === "free-model-a"));
  });
});

test("a network failure does not justify paid spend", async () => {
  await withRouter(async (router) => {
    const outcome = await router.recordFailure({ providerID: "opencode", id: "free-model-a" }, "network_error");
    assert.equal(outcome.escalate, false);
    assert.match(outcome.reason, /not a justification/);
  });
});

test("quota exhaustion with no free alternative selects the cheapest paid model", async () => {
  await withRouter(async (router) => {
    await router.recordFailure({ providerID: "opencode", id: "free-model-a" }, "quota_exhausted");
    await router.recordFailure({ providerID: "opencode", id: "free-model-b" }, "quota_exhausted");
    const decision = await router.route(implTask);
    assert.equal(decision.free, false);
    assert.equal(decision.selected?.id, "paid-cheap");
    assert.equal(decision.reason, "free-unavailable");
    assert.match(decision.detail, /No usable free model/);
    assert.match(decision.detail, /earliest recovery/i);
  });
});

test("a higher-capability paid model is escalated to when the task justifies it", async () => {
  await withRouter(async (router) => {
    await router.recordFailure({ providerID: "opencode", id: "free-model-a" }, "quota_exhausted");
    await router.recordFailure({ providerID: "opencode", id: "free-model-b" }, "quota_exhausted");
    const decision = await router.route({ ...implTask, class: "architecture" });
    assert.equal(decision.free, false);
    assert.equal(decision.selected?.id, "paid-strong");
    assert.equal(decision.reason, "paid-escalation");
  });
});

test("an invalid model id is permanently disabled", async () => {
  await withRouter(async (router) => {
    await router.recordFailure({ providerID: "opencode", id: "free-model-a" }, "invalid_model");
    const blocked = router.blockedModels();
    assert.ok(blocked.some((b) => b.model.id === "free-model-a" && b.reason === "permanently disabled"));
    const decision = await router.route(implTask);
    assert.equal(decision.selected?.id, "free-model-b");
  });
});

test("a recovered free model is preferred again after its cooldown expires", async () => {
  await withRouter(
    async (router) => {
      await router.recordFailure({ providerID: "opencode", id: "free-model-a" }, "rate_limited");
      // Prefer free-model-a so we can observe the recovery.
      const before = await router.route(implTask, { preferredModel: { providerID: "opencode", id: "free-model-a" } });
      assert.notEqual(before.selected?.id, "free-model-a", "model should be cooling down");

      await new Promise((r) => setTimeout(r, 20));
      const { recovered } = await router.recover();
      assert.ok(recovered.some((m) => m.id === "free-model-a"), "model should recover");

      const after = await router.route(implTask, { preferredModel: { providerID: "opencode", id: "free-model-a" } });
      assert.equal(after.selected?.id, "free-model-a");
      assert.equal(after.free, true);
    },
    { rateLimitCooldownMs: 5 },
  );
});

test("provider-level quota exhaustion blocks that provider's models", async () => {
  await withRouter(
    async (router) => {
      const availability = router.availability("implementation");
      const goModels = availability.filter((a) => a.model.providerID === "opencode-go");
      assert.ok(goModels.length > 0);
      assert.ok(goModels.every((a) => !a.reason.includes("free tier")), "paid models are not 'free tier'");
      const blockedGo = availability.filter((a) => a.model.providerID === "opencode-go" && a.reason.includes("quota exhausted"));
      assert.ok(blockedGo.length > 0, "provider-limited models must be reported as unavailable");
    },
    {},
    { usage: [{ providerId: "opencode-go", window: "weekly", percent: 100, limited: true }] },
  );
});

test("estimateContext scales with the task's acceptance criteria", () => {
  const small = estimateContext({ class: "docs", acceptanceCriteria: [], verification: [] });
  const large = estimateContext({ class: "architecture", acceptanceCriteria: ["a", "b", "c", "d"], verification: ["v1", "v2"] });
  assert.ok(large > small);
});

test("an empty catalogue yields an unavailable decision, never a hardcoded model", async () => {
  await withRouter(
    async (router) => {
      const decision = await router.route(implTask);
      assert.equal(decision.available, false);
      assert.equal(decision.selected, undefined);
      assert.equal(decision.reason, "no-route");
      assert.match(decision.detail, /No models were discovered/);
    },
    {},
    { models: [], agents: [] },
  );
});

test("the catalogue is read live, not hardcoded", async () => {
  await withRouter(
    async (router) => {
      const models = router.models.map((m) => m.id);
      assert.ok(models.includes("free-model-a"), `catalogue: ${JSON.stringify(models)}`);
      assert.equal(models.length, MOCK_ALL_MODELS.length);
    },
    {},
    { models: MOCK_ALL_MODELS },
  );
});
