import { test } from "node:test";
import assert from "node:assert/strict";
import {
  confusion,
  fileBand,
  groupedFolds,
  groupWeights,
  mean,
  median,
  holdoutSplit,
  lineBand,
  percentile,
  percentilesWithin,
  percentileWhere,
  ranks,
  series,
  spearman,
} from "../eval/metrics.ts";

test("nearest-rank percentiles on a small list", () => {
  const xs = series([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(percentile(xs, 50), 5);
  assert.equal(percentile(xs, 90), 9);
  assert.equal(percentile(xs, 100), 10);
  assert.equal(percentile(series([]), 50), null);
});

test("percentileWhere reports the empirical CDF of a cutoff", () => {
  assert.equal(percentileWhere(series([1, 2, 15, 16]), 15), 75);
  assert.equal(percentileWhere(series([]), 15), null);
});

test("ranks average ties", () => {
  assert.deepEqual(ranks(series([10, 20, 20, 40])).values, [1, 2.5, 2.5, 4]);
});

test("Spearman is 1 for a strictly increasing pair and -1 when reversed", () => {
  assert.equal(spearman(series([1, 2, 3, 4]), series([10, 20, 30, 40])), 1);
  assert.equal(spearman(series([1, 2, 3, 4]), series([40, 30, 20, 10])), -1);
  assert.equal(spearman(series([1]), series([1])), null);
});

test("file and line bands match the calibration cuts", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 7, 8].map(fileBand), ["1", "1", "2-3", "2-3", "4-7", "4-7", "8+"]);
  assert.deepEqual([0, 29, 30, 199, 200, 999, 1000].map(lineBand), ["<30", "<30", "30-199", "30-199", "200-999", "200-999", "1000+"]);
});

test("band confusion counts agreement on the diagonal", () => {
  const c = confusion(["1", "2-3"] as const, [
    { actual: "1", predicted: "1" },
    { actual: "1", predicted: "2-3" },
    { actual: "2-3", predicted: "2-3" },
  ]);
  assert.equal(c.matrix["1"]["1"], 1);
  assert.equal(c.matrix["1"]["2-3"], 1);
  assert.equal(c.agree, 2);
  assert.equal(c.agreement, 2 / 3);
});

test("holdout is the newest 20% by closedAt and is disjoint from train", () => {
  const cases = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({
    issueNumber: n,
    closedAt: `2026-01-${String(n).padStart(2, "0")}T00:00:00Z`,
  }));
  const { train, holdout } = holdoutSplit(cases);
  assert.equal(holdout.length, 2);
  assert.deepEqual(holdout.map((c) => c.issueNumber), [9, 10]);
  assert.deepEqual(train.map((c) => c.issueNumber), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(train.some((c) => holdout.includes(c)), false);
});

test("grouped CV keeps each of 6 repos inside one of 5 folds", () => {
  const cases = [..."abcdef"].flatMap((r, i) => Array.from({ length: i + 1 }, () => ({ repo: `o/${r}` })));
  const folds = groupedFolds(cases);
  assert.equal(folds.length, 5);
  assert.deepEqual(folds.flatMap((f) => f.repos).sort(), ["o/a", "o/b", "o/c", "o/d", "o/e", "o/f"]);
  assert.equal(folds.flatMap((f) => f.cases).length, cases.length);
  for (const f of folds) assert.ok(f.cases.every((c) => f.repos.includes(c.repo)));
});

test("within-group percentiles rank each value against its own group only", () => {
  const got = percentilesWithin(series([1, 100, 2, 200]), ["a", "b", "a", "b"]);
  assert.deepEqual(got.values, [50, 50, 100, 100]);
});

test("repo weights make the pooled mean equal the mean of the repo means", () => {
  const groups = ["a", "a", ...Array<string>(8).fill("b")];
  const xs = series([2, 4, ...Array<number>(8).fill(9)]);
  assert.ok(Math.abs(mean(xs, groupWeights(groups))! - (3 + 9) / 2) < 1e-9);
  assert.equal(median(xs, groupWeights(groups)), 4);
  assert.equal(median(xs), 9);
});

test("weighted Spearman of a constant series is null, not a rounding artefact", () => {
  const groups = [..."aaabbbbbbb"];
  const xs = series(groups.map(() => 7));
  assert.equal(spearman(xs, series(groups.map((_, i) => i)), groupWeights(groups)), null);
});
