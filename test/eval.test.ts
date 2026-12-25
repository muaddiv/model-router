import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCases, replay, type EvalCase } from "../src/eval.ts";
import { ALL_FLAGS } from "../src/flags.ts";
import { defaultConfig, estimateCostUsd as cost } from "../src/router.ts";

const full = { ...defaultConfig, flags: ALL_FLAGS };

const base = { readinessScore: 9, filesTouched: 1, changedLines: 10 };
const mk = (id: string, minTier: EvalCase["minTier"], w: Partial<EvalCase["workItem"]> = {}): EvalCase => ({
  id, minTier, workItem: { ...base, ...w }, inputTokens: 80_000, outputTokens: 8_000,
});
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);

test("exact route costs one attempt", () => {
  const r = replay([mk("a", "haiku")], full);
  assert.deepEqual([r.ran, r.exact, r.under, r.over], [1, 1, 0, 0]);
  near(r.costUsd.routed, cost("haiku", 80_000, 8_000));
  near(r.costUsd.allSonnet, cost("sonnet", 80_000, 8_000));
});

test("under-route pays the failed cheap run plus the rerun", () => {
  const r = replay([mk("a", "sonnet")], full); // router picks haiku
  assert.equal(r.under, 1);
  near(r.costUsd.routed, cost("haiku", 80_000, 8_000) + cost("sonnet", 80_000, 8_000));
});

test("over-route is one attempt at the higher tier", () => {
  const r = replay([mk("a", "haiku", { filesTouched: 2 })], full); // router picks sonnet
  assert.equal(r.over, 1);
  near(r.costUsd.routed, cost("sonnet", 80_000, 8_000));
});

test("all-sonnet baseline escalates to opus when opus is required", () => {
  const r = replay([mk("a", "opus", { schemaChange: true })], full);
  near(r.costUsd.allSonnet, cost("sonnet", 80_000, 8_000) + cost("opus", 80_000, 8_000));
  near(r.costUsd.routed, cost("opus", 80_000, 8_000));
});

test("cases the router will not run are excluded from cost", () => {
  const r = replay([mk("a", "haiku", { readinessScore: 3 })], full);
  assert.deepEqual([r.notRun, r.ran, r.costUsd.routed], [1, 0, 0]);
});

test("with the gates off every case runs, weak tickets floored at sonnet", () => {
  const r = replay([mk("a", "haiku", { readinessScore: 3 })]);
  assert.deepEqual([r.notRun, r.ran, r.over], [0, 1, 1]);
});

test("parseCases rejects malformed input", () => {
  assert.throws(() => parseCases({}), /array/);
  assert.throws(() => parseCases([{ id: "x" }]), /case 0/);
  assert.throws(() => parseCases([{ ...mk("a", "haiku"), minTier: "gpt" }]), /case 0/);
});

test("judgeFields ablation changes the replay result on a judged case", () => {
  const judged: EvalCase = {
    ...mk("j", "haiku"),
    workItem: { ...base, judgment: { type: "bug", effort: "s", risk: "high", confidence: "low", gaps: [] } },
  };
  const cfg = (judgeFields: "effort" | "effort+risk" | "full") => ({ ...defaultConfig, flags: { ...defaultConfig.flags, haikuRouting: true }, judgeFields });
  const effort = replay([judged], cfg("effort"));
  const risk = replay([judged], cfg("effort+risk"));
  assert.deepEqual([effort.exact, effort.over], [1, 0]); // effort s alone says haiku, which is right
  assert.deepEqual([risk.exact, risk.over], [0, 1]); // high risk moves it to sonnet: wasted money here
  assert.ok(risk.costUsd.routed > effort.costUsd.routed);
  assert.deepEqual(replay([judged], cfg("full")).over, 1);
});
