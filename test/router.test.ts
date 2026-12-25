import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, route, escalate, estimateCostUsd, type Config, type WorkItem } from "../src/router.ts";

const base: WorkItem = { readinessScore: 9, filesTouched: 1, changedLines: 10 };
const gated = (flags: Partial<Config["flags"]>): Config => ({ ...defaultConfig, flags: { ...defaultConfig.flags, ...flags } });
const on = gated({ askHuman: true, planFirst: true });
const tierOf = (i: Partial<WorkItem>) => {
  const d = route({ ...base, ...i });
  assert.equal(d.action, "run");
  return d.action === "run" ? d : (undefined as never);
};

test("flags are off by default", () => {
  assert.deepEqual(defaultConfig.flags, { askHuman: false, planFirst: false });
});

test("gate, with both flags on", () => {
  assert.equal(route({ ...base, readinessScore: 4 }, on).action, "ask-human");
  assert.equal(route({ ...base, blocked: true }, on).action, "ask-human");
  assert.equal(route({ ...base, readinessScore: 6 }, on).action, "plan-first");
  assert.equal(route({ ...base, readinessScore: 6, hasPlan: true }, on).action, "run");
});

test("with the gates off, a weak ticket is scored and routed by size, never stopped", () => {
  for (const readinessScore of [2, 4, 6]) {
    const d = route({ ...base, readinessScore });
    assert.equal(d.action, "run");
    assert.equal(d.action === "run" && d.tier, "sonnet"); // thin tickets floor at sonnet
  }
  const d = route({ ...base, readinessScore: 3, blocked: true });
  assert.equal(d.action === "run" && d.tier, "sonnet");
  assert.match(d.reason, /askHuman flag off \(would be ask-human: open design question/);
  assert.equal(tierOf({ readinessScore: 9 }).tier, "haiku");
});

test("each flag controls only its own gate", () => {
  assert.equal(route({ ...base, readinessScore: 4 }, gated({ askHuman: true })).action, "ask-human");
  assert.equal(route({ ...base, readinessScore: 6 }, gated({ askHuman: true })).action, "run");
  assert.equal(route({ ...base, readinessScore: 6 }, gated({ planFirst: true })).action, "plan-first");
  assert.equal(route({ ...base, readinessScore: 4 }, gated({ planFirst: true })).action, "plan-first");
  assert.match(route({ ...base, readinessScore: 6 }, gated({ askHuman: true })).reason, /planFirst flag off \(would be plan-first/);
});

test("size tiers", () => {
  assert.equal(tierOf({}).tier, "haiku");
  assert.equal(tierOf({ changedLines: 30 }).tier, "sonnet");
  assert.equal(tierOf({ filesTouched: 5 }).tier, "sonnet");
  assert.equal(tierOf({ filesTouched: 6 }).tier, "opus");
  assert.equal(tierOf({ schemaChange: true }).tier, "opus");
  assert.equal(tierOf({ estimatedInputTokens: 150_000 }).tier, "sonnet");
});

test("risk path bumps one tier and needs plan approval", () => {
  const d = tierOf({ paths: ["src/auth/login.ts"] });
  assert.equal(d.tier, "sonnet");
  assert.equal(d.requiresHumanPlanApproval, true);
  assert.equal(tierOf({ filesTouched: 6, paths: ["db/migrations/1.sql"] }).tier, "opus");
  assert.equal(tierOf({ paths: ["src/ui/button.ts"] }).requiresHumanPlanApproval, false);
});

test("escalation", () => {
  const s = { tier: "haiku" as const, sameErrorFailures: 0, touchedOutsideAllowedFiles: false, tokensUsed: 0, testsPassing: false };
  assert.equal(escalate(s).action, "continue");
  assert.deepEqual(escalate({ ...s, sameErrorFailures: 2 }), { action: "escalate", tier: "sonnet", reason: "tests failed twice on the same error" });
  assert.equal(escalate({ ...s, tokensUsed: 75_000 }).action, "escalate");
  assert.equal(escalate({ ...s, tokensUsed: 75_000, testsPassing: true }).action, "continue");
  assert.equal(escalate({ ...s, tier: "opus", touchedOutsideAllowedFiles: true }).action, "stop");
});

test("cost matches the report's 80k/8k examples", () => {
  assert.ok(Math.abs(estimateCostUsd("haiku", 80_000, 8_000) - 0.012) < 1e-9);
  assert.ok(Math.abs(estimateCostUsd("sonnet", 80_000, 8_000) - 0.24) < 1e-9);
  assert.ok(Math.abs(estimateCostUsd("opus", 80_000, 8_000) - 0.48) < 1e-9);
});
