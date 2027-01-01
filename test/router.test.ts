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
  const { githubIntake, llmScoring, llmBackend, claudeCliBackend, anthropicApiBackend, ...optIn } = DEFAULT_FLAGS;
  assert.ok(Object.values(optIn).every((v) => v === false)); // opt-in flags start off
  assert.deepEqual([githubIntake, llmScoring, llmBackend, claudeCliBackend, anthropicApiBackend], [true, true, true, true, true]); // kill switches start on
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

test("riskTierBump never raises a sonnet-sized item to opus, judged or keyword", () => {
  const bump = gated({ haikuRouting: true, riskTierBump: true });
  const judged = route(
    {
      readinessScore: 0,
      filesTouched: 1,
      changedLines: 30,
      paths: ["src/auth/login.ts"],
      judgment: { type: "bug", effort: "m", risk: "low", confidence: "high", gaps: [], filesTouched: 2, changedLines: 40, needsPlan: false },
    },
    bump,
  );
  assert.equal(judged.action === "run" && judged.tier, "sonnet");
  const keyword = route({ readinessScore: 9, filesTouched: 2, changedLines: 40, paths: ["src/auth/login.ts"] }, bump);
  assert.equal(keyword.action === "run" && keyword.tier, "sonnet");
  const haiku = route({ ...base, paths: ["src/auth/login.ts"] }, bump);
  assert.equal(haiku.action === "run" && haiku.tier, "sonnet");
  const alreadyOpus = route({ ...base, filesTouched: 6, paths: ["src/auth/login.ts"] }, bump);
  assert.equal(alreadyOpus.action === "run" && alreadyOpus.tier, "opus");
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

// ---- judged items: tier comes from the judgment table, not from SIZE_RULES ----
const j = (o: Partial<NonNullable<WorkItem["judgment"]>> = {}): WorkItem => ({
  readinessScore: 0, // a derived placeholder: must not matter when a judgment is present
  filesTouched: 1,
  changedLines: 30,
  judgment: { type: "bug", effort: "s", risk: "low", confidence: "high", gaps: [], ...o },
});
const hk = gated({ haikuRouting: true });
const judged = (o: Parameters<typeof j>[0], cfg: Config = hk) => {
  const d = route(j(o), cfg);
  assert.equal(d.action, "run");
  return d.action === "run" ? d.tier : (undefined as never);
};

test("judged: xs or s, low risk, high confidence goes to haiku, or sonnet while haikuRouting is off", () => {
  assert.equal(judged({ effort: "xs" }), "haiku");
  assert.equal(judged({ effort: "s" }), "haiku");
  const off = route(j({ effort: "xs" }));
  assert.ok(off.action === "run" && off.tier === "sonnet");
  assert.match(off.reason, /haikuRouting flag off \(would be haiku\)/);
});

test("judged: haiku needs low risk and high confidence", () => {
  assert.equal(judged({ risk: "elevated" }), "sonnet");
  assert.equal(judged({ confidence: "medium" }), "sonnet");
});

test("judged: effort m, l and xl stay sonnet on effort alone", () => {
  assert.equal(judged({ effort: "m" }), "sonnet");
  assert.equal(judged({ effort: "l" }), "sonnet");
  assert.equal(judged({ effort: "xl" }), "sonnet");
});

test("judged: effort m with low confidence or elevated/high risk does not route to opus", () => {
  assert.equal(judged({ effort: "xs", risk: "high" }), "sonnet"); // bump may still move haiku to sonnet
  assert.equal(judged({ effort: "m", risk: "elevated" }), "sonnet");
  assert.equal(judged({ effort: "m", risk: "high" }), "sonnet");
  assert.equal(judged({ effort: "m", confidence: "low" }), "sonnet");
  assert.equal(judged({ effort: "m", risk: "high", confidence: "low" }), "sonnet");
  assert.equal(judged({ effort: "l", risk: "high", confidence: "low" }), "sonnet");
});

const gaps = (n: number) => Array.from({ length: n }, () => ({ what: "where?", kind: "discoverable" as const }));

test("judged: each of the six signals counts once, and three of them route to opus", () => {
  const signals: Parameters<typeof j>[0][] = [{ needsPlan: true }, { effort: "l" }, { filesTouched: 4 }, { changedLines: 150 }, { gaps: gaps(3) }, { type: "chore" }];
  signals.forEach((a, x) => {
    assert.notEqual(judged(a), "opus");
    signals.slice(x + 1).forEach((b, y) => {
      assert.notEqual(judged({ ...a, ...b }), "opus");
      for (const c of signals.slice(x + y + 2)) assert.equal(judged({ ...a, ...b, ...c }), "opus");
    });
  });
});

test("judged: a value just under its cutoff is not a signal", () => {
  assert.equal(judged({ effort: "l", needsPlan: true, filesTouched: 3, changedLines: 149, gaps: gaps(2) }), "sonnet");
  assert.equal(judged({ effort: "m", needsPlan: true, filesTouched: 4 }), "sonnet");
  assert.equal(judged({ effort: "xl", needsPlan: true, filesTouched: 4 }), "opus");
});

test("judged: opus needs no plan when three other signals agree", () => {
  assert.equal(judged({ effort: "l", filesTouched: 4, changedLines: 150 }), "opus");
});

test("judged: the reason names the signals that agreed", () => {
  const d = route(j({ effort: "l", filesTouched: 5, needsPlan: true }), hk);
  assert.match(d.reason, /3 of 6 opus signals: needs a plan, effort l, 5 files/);
});

test("judged: config overrides the opus file and line thresholds", () => {
  const item = { effort: "l", needsPlan: true, filesTouched: 6, changedLines: 200 } as const;
  assert.equal(judged(item, { ...hk, judgeOpusFiles: 6, judgeOpusLines: 2000 }), "opus");
  assert.equal(judged(item, { ...hk, judgeOpusFiles: 20, judgeOpusLines: 200 }), "opus");
  assert.equal(judged(item, { ...hk, judgeOpusFiles: 7, judgeOpusLines: 201 }), "sonnet");
});

test("judged: the type signal counts only when judgeFields is full", () => {
  const item = { type: "feature", effort: "l", needsPlan: true } as const;
  assert.equal(judged(item), "opus");
  assert.equal(judged(item, { ...hk, judgeFields: "effort+risk" }), "sonnet");
});

test("judged: missing scale fields degrade safely and do not look big", () => {
  assert.equal(judged({ effort: "l" }), "sonnet");
  assert.equal(judged({ effort: "xl", confidence: "low" }), "sonnet");
  assert.equal(judged({ effort: "xl", needsPlan: true }), "sonnet");
});

test("judged: feature and refactor floor at sonnet, other types do not", () => {
  assert.equal(judged({ type: "feature" }), "sonnet");
  assert.equal(judged({ type: "refactor" }), "sonnet");
  for (const type of ["bug", "chore", "spike"] as const) assert.equal(judged({ type }), "haiku");
});

test("judged: a needs_decision gap asks a human, a discoverable gap or low confidence plans first, each behind its flag", () => {
  const ask = gated({ askHuman: true });
  const plan = gated({ planFirst: true });
  const stuck = { gaps: [{ what: "which provider?", kind: "needs_decision" as const }] };
  assert.equal(route(j(stuck), ask).action, "ask-human");
  assert.equal(route(j(stuck)).action, "run"); // flag off: scored and routed anyway
  const find = { gaps: [{ what: "where is the retry loop?", kind: "discoverable" as const }] };
  assert.equal(route(j(find), plan).action, "plan-first");
  assert.equal(route(j(find), ask).action, "run"); // a discoverable gap is not a human question
  assert.equal(route(j({ confidence: "low" }), plan).action, "plan-first");
  assert.equal(route(j({ needsPlan: true }), plan).action, "plan-first");
  assert.equal(route({ ...j(find), hasPlan: true }, plan).action, "run");
  assert.equal(route(j(), plan).action, "run"); // a clean judgment passes both gates even with readinessScore 0
  assert.equal(route(j(), ask).action, "run");
});

test("judgeFields ablates which judgment fields pick the tier", () => {
  const item = j({ effort: "s", risk: "high", confidence: "low", type: "feature" });
  const tier = (judgeFields: Config["judgeFields"]) => {
    const d = route(item, { ...hk, judgeFields });
    return d.action === "run" ? d.tier : undefined;
  };
  assert.equal(tier("effort"), "haiku");
  assert.equal(tier("effort+risk"), "sonnet");
  assert.equal(tier("full"), "sonnet");
  const m = j({ effort: "m", confidence: "low" });
  const mTier = (judgeFields: Config["judgeFields"]) => {
    const d = route(m, { ...hk, judgeFields });
    return d.action === "run" ? d.tier : undefined;
  };
  assert.equal(mTier("effort+risk"), "sonnet"); // confidence ignored
  assert.equal(mTier("full"), "sonnet"); // low confidence does not bump m to opus
});

test("an item without a judgment routes exactly as before", () => {
  const item = { ...base, filesTouched: 3, paths: ["src/auth/x.ts"] };
  assert.deepEqual(route({ ...item, judgment: undefined }, full), route(item, full));
  assert.deepEqual(route(item), route(item, { ...defaultConfig, judgeFields: "effort" }));
});
