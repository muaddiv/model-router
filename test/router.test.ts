import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_FLAGS, DEFAULT_FLAGS } from "../src/flags.ts";
import { defaultConfig, route, escalate, estimateCostUsd, type Config, type WorkItem } from "../src/router.ts";

const base: WorkItem = { readinessScore: 9, filesTouched: 1, changedLines: 10 };
const gated = (flags: Partial<Config["flags"]>): Config => ({ ...defaultConfig, flags: { ...defaultConfig.flags, ...flags } });
const on = gated({ askHuman: true, planFirst: true });
const full: Config = { ...defaultConfig, flags: ALL_FLAGS };
const tierOf = (i: Partial<WorkItem>) => {
  const d = route({ ...base, ...i }, full);
  assert.equal(d.action, "run");
  return d.action === "run" ? d : (undefined as never);
};

test("opt-in flags are off and kill switches are on by default", () => {
  assert.deepEqual(defaultConfig.flags, DEFAULT_FLAGS);
  const { githubIntake, groqBackend, claudeCliBackend, anthropicApiBackend, ...optIn } = DEFAULT_FLAGS;
  assert.ok(Object.values(optIn).every((v) => v === false)); // opt-in flags start off
  assert.deepEqual([githubIntake, groqBackend, claudeCliBackend, anthropicApiBackend], [true, true, true, true]); // kill switches start on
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

test("haikuRouting off floors every ticket at sonnet and says so", () => {
  const d = route(base);
  assert.equal(d.action === "run" && d.tier, "sonnet");
  assert.match(d.reason, /haikuRouting flag off \(would be haiku\)/);
  const on = route(base, gated({ haikuRouting: true }));
  assert.equal(on.action === "run" && on.tier, "haiku");
  const big = route({ ...base, filesTouched: 6 });
  assert.equal(big.action === "run" && big.tier, "opus"); // only the floor moves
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

test("risk path bumps one tier and needs plan approval, each behind its own flag", () => {
  const item = { ...base, paths: ["src/auth/login.ts"] };
  const off = route(item, gated({ haikuRouting: true }));
  assert.ok(off.action === "run" && off.tier === "haiku" && !off.requiresHumanPlanApproval);
  assert.match(off.reason, /riskTierBump flag off \(risk path src\/auth\/login.ts would go one tier up\)/);
  assert.match(off.reason, /humanPlanApproval flag off/);
  const bump = route(item, gated({ haikuRouting: true, riskTierBump: true }));
  assert.ok(bump.action === "run" && bump.tier === "sonnet" && !bump.requiresHumanPlanApproval);
  const approve = route(item, gated({ haikuRouting: true, humanPlanApproval: true }));
  assert.ok(approve.action === "run" && approve.tier === "haiku" && approve.requiresHumanPlanApproval);
  const d = tierOf({ paths: ["src/auth/login.ts"] });
  assert.equal(d.tier, "sonnet");
  assert.equal(d.requiresHumanPlanApproval, true);
  assert.equal(tierOf({ filesTouched: 6, paths: ["db/migrations/1.sql"] }).tier, "opus");
  assert.equal(tierOf({ paths: ["src/ui/button.ts"] }).requiresHumanPlanApproval, false);
});

test("escalation is off by default: always continue", () => {
  const bad = { tier: "haiku" as const, sameErrorFailures: 5, touchedOutsideAllowedFiles: true, tokensUsed: 1e9, testsPassing: false };
  assert.deepEqual(escalate(bad), { action: "continue" });
});

test("escalation", () => {
  const e = (x: Parameters<typeof escalate>[0]) => escalate(x, full);
  const s = { tier: "haiku" as const, sameErrorFailures: 0, touchedOutsideAllowedFiles: false, tokensUsed: 0, testsPassing: false };
  assert.equal(e(s).action, "continue");
  assert.deepEqual(e({ ...s, sameErrorFailures: 2 }), { action: "escalate", tier: "sonnet", reason: "tests failed twice on the same error" });
  assert.equal(e({ ...s, tokensUsed: 75_000 }).action, "escalate");
  assert.equal(e({ ...s, tokensUsed: 75_000, testsPassing: true }).action, "continue");
  assert.equal(e({ ...s, tier: "opus", touchedOutsideAllowedFiles: true }).action, "stop");
});

test("cost matches the report's 80k/8k examples", () => {
  assert.ok(Math.abs(estimateCostUsd("haiku", 80_000, 8_000) - 0.012) < 1e-9);
  assert.ok(Math.abs(estimateCostUsd("sonnet", 80_000, 8_000) - 0.24) < 1e-9);
  assert.ok(Math.abs(estimateCostUsd("opus", 80_000, 8_000) - 0.48) < 1e-9);
});
