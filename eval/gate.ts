// The bias gate: baselines, a size multiplier tested on held-out repos, bootstrap
// ranges and "should be Opus" scoring. Pure functions; report.ts builds the rows.
import { absLogRatio, groupedFolds, groupWeights, median, percentile, series, share, spearman } from "./metrics.ts";
import { OPUS_SIGNALS_NEEDED } from "../src/router.ts";

export interface Size {
  files: number;
  lines: number;
}

export interface GateRow {
  repo: string;
  actual: Size;
  /** `otherSignals` counts the Opus signals that are not a size cutoff. */
  pred: { files?: number; lines?: number; otherSignals?: number };
}

export type Cutoffs = Size;

export interface SizeScores {
  linesLogRatio: number | null;
  linesSpearman: number | null;
  filesLogRatio: number | null;
  filesSpearman: number | null;
}

export interface Range {
  value: number | null;
  low: number | null;
  high: number | null;
}

export interface OpusScore {
  shouldBe: number;
  routed: number;
  recall: number | null;
  precision: number | null;
}

export interface Multiplier {
  lines: number | null;
  files: number | null;
}

const KEYS = ["files", "lines"] as const;
type Key = (typeof KEYS)[number];

type Scored = { repo: string; pred: number; actual: number };

const scored = (rows: GateRow[], key: Key): Scored[] =>
  rows.flatMap((r) => (r.pred[key] === undefined ? [] : [{ repo: r.repo, pred: r.pred[key], actual: r.actual[key] }]));

const weightsOf = (rows: { repo: string }[]) => groupWeights(rows.map((r) => r.repo));

function logRatio(rows: Scored[]): number | null {
  return median(series(rows.map(absLogRatio)), weightsOf(rows));
}

function rankCorrelation(rows: Scored[]): number | null {
  return spearman(series(rows.map((r) => r.pred)), series(rows.map((r) => r.actual)), weightsOf(rows));
}

export function sizeScores(rows: GateRow[]): SizeScores {
  const lines = scored(rows, "lines");
  const files = scored(rows, "files");
  return {
    linesLogRatio: logRatio(lines),
    linesSpearman: rankCorrelation(lines),
    filesLogRatio: logRatio(files),
    filesSpearman: rankCorrelation(files),
  };
}

/** One scale per size field: the repo-weighted median of (actual + 1) / (predicted + 1). */
export function fitMultiplier(rows: GateRow[]): Multiplier {
  const fit = (key: Key) => {
    const s = scored(rows, key);
    const m = median(series(s.map((r) => Math.log((r.actual + 1) / (r.pred + 1)))), weightsOf(s));
    return m === null ? null : Math.exp(m);
  };
  return { files: fit("files"), lines: fit("lines") };
}

const scale = (pred: number | undefined, m: number | null) =>
  pred === undefined || m === null ? undefined : Math.max(0, (pred + 1) * m - 1);

export function applyMultiplier(rows: GateRow[], m: Multiplier): GateRow[] {
  return rows.map((r) => ({ ...r, pred: { otherSignals: r.pred.otherSignals, files: scale(r.pred.files, m.files), lines: scale(r.pred.lines, m.lines) } }));
}

/** Each repo's rows, scaled by a multiplier fitted on other folds' repos only. Empty with one repo. */
export function heldOutScaled(rows: GateRow[]): GateRow[] {
  const folds = groupedFolds(rows);
  if (folds.length < 2) return [];
  return folds.flatMap((fold) => {
    const train = rows.filter((r) => !fold.repos.includes(r.repo));
    return applyMultiplier(fold.cases, fitMultiplier(train));
  });
}

/** Baseline A: predict every row with its repo's median actual lines in `train`. */
export function medianBaseline(train: GateRow[], rows: GateRow[]): GateRow[] {
  return rows.map((r) => {
    const own = train.filter((t) => t.repo === r.repo).map((t) => t.actual.lines);
    return { ...r, pred: { lines: median(series(own)) ?? undefined } };
  });
}

/** Today's Opus rule: enough signals agree, counting each size cutoff as one. */
export function routesBig(row: GateRow, cut: Cutoffs): boolean {
  const { files = 0, lines = 0, otherSignals = 0 } = row.pred;
  return otherSignals + Number(files >= cut.files) + Number(lines >= cut.lines) >= OPUS_SIGNALS_NEEDED;
}

/** The largest 10% of each repo by actual size (at least one row). */
export function shouldBeOpus(rows: GateRow[]): Set<GateRow> {
  const repos = [...new Set(rows.map((r) => r.repo))];
  return new Set(
    repos.flatMap((repo) => {
      const own = rows.filter((r) => r.repo === repo).sort((a, b) => b.actual.lines - a.actual.lines || b.actual.files - a.actual.files);
      return own.slice(0, Math.max(1, Math.round(own.length * 0.1)));
    }),
  );
}

interface Hits {
  shouldBe: number;
  routed: number;
  both: number;
}

function hitsOf(rows: GateRow[], cut: Cutoffs): Hits {
  const want = shouldBeOpus(rows);
  const routed = rows.filter((r) => routesBig(r, cut));
  return { shouldBe: want.size, routed: routed.length, both: routed.filter((r) => want.has(r)).length };
}

const toScore = (h: Hits): OpusScore => ({
  shouldBe: h.shouldBe,
  routed: h.routed,
  recall: share({ n: h.both, d: h.shouldBe }),
  precision: share({ n: h.both, d: h.routed }),
});

export const opusScore = (rows: GateRow[], cut: Cutoffs): OpusScore => toScore(hitsOf(rows, cut));

/** The grid cutoffs with the best F1. Ties go to the earlier entry, so put today's cutoffs first. */
export function tuneCutoffs(rows: GateRow[], grid: Cutoffs[]): Cutoffs {
  const want = shouldBeOpus(rows);
  const f1 = (cut: Cutoffs) => {
    const routed = rows.filter((r) => routesBig(r, cut));
    return (2 * routed.filter((r) => want.has(r)).length) / (routed.length + want.size);
  };
  let best = grid[0]!;
  let bestF1 = f1(best);
  for (const cut of grid.slice(1)) {
    const score = f1(cut);
    if (score > bestF1) [best, bestF1] = [cut, score];
  }
  return best;
}

/** Recall and precision of cutoffs tuned on other folds' repos. Undefined with one repo. */
export function heldOutTuned(rows: GateRow[], grid: Cutoffs[]): OpusScore | undefined {
  const folds = groupedFolds(rows);
  if (folds.length < 2) return undefined;
  const total: Hits = { shouldBe: 0, routed: 0, both: 0 };
  for (const fold of folds) {
    const cut = tuneCutoffs(rows.filter((r) => !fold.repos.includes(r.repo)), grid);
    const h = hitsOf(fold.cases, cut);
    total.shouldBe += h.shouldBe;
    total.routed += h.routed;
    total.both += h.both;
  }
  return toScore(total);
}

/** Small seeded generator, so a rerun prints the same ranges. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Resamples whole repos with replacement. A repo drawn twice counts as two repos. */
export function resampleRepos(rows: GateRow[], n = 1000): GateRow[][] {
  const groups = [...new Set(rows.map((r) => r.repo))].sort().map((repo) => rows.filter((r) => r.repo === repo));
  const random = mulberry32(1);
  return Array.from({ length: groups.length ? n : 0 }, () =>
    groups.flatMap((_, draw) => groups[Math.floor(random() * groups.length)]!.map((r) => ({ ...r, repo: `${r.repo}~${draw}` }))),
  );
}

/** 2.5th and 97.5th percentiles of `stat` over the resamples, around its value on the real rows. */
export function rangeOf(rows: GateRow[], samples: GateRow[][], stat: (rows: GateRow[]) => number | null): Range {
  const values = series(samples.map(stat).filter((v): v is number => v !== null));
  return { value: stat(rows), low: percentile(values, 2.5), high: percentile(values, 97.5) };
}

/** The rows of `scaled` that came from the same draws as `sample`. */
function sameDraws(sample: GateRow[], scaled: Map<string, GateRow[]>): GateRow[] {
  const draws = [...new Set(sample.map((r) => r.repo))];
  return draws.flatMap((draw) => (scaled.get(draw.split("~")[0]!) ?? []).map((r) => ({ ...r, repo: draw })));
}

export interface GateReport {
  /** Baseline A (repo median lines), baseline B (the judge) and the judge scaled by the held-out multiplier. */
  baseline: SizeScores;
  judge: Record<keyof SizeScores, Range>;
  scaled: Record<keyof SizeScores, Range> | undefined;
  /** Judge |log ratio| minus scaled |log ratio|. Positive means the multiplier helps. */
  linesGain: Range | undefined;
  filesGain: Range | undefined;
  /** Fitted on all of these rows, and on each repo alone. */
  multiplier: Multiplier;
  repoMultipliers: Record<string, Multiplier>;
  opus: {
    cutoffs: Cutoffs;
    before: OpusScore;
    after: OpusScore | undefined;
    tuned: { cutoffs: Cutoffs; filesRange: Range; linesRange: Range; heldOut: OpusScore | undefined };
  };
}

const SCORE_KEYS: (keyof SizeScores)[] = ["linesLogRatio", "linesSpearman", "filesLogRatio", "filesSpearman"];

function scoreRanges(rows: GateRow[], samples: GateRow[][]): Record<keyof SizeScores, Range> {
  const all = samples.map(sizeScores);
  const real = sizeScores(rows);
  return Object.fromEntries(
    SCORE_KEYS.map((key) => {
      const values = series(all.map((s) => s[key]).filter((v): v is number => v !== null));
      return [key, { value: real[key], low: percentile(values, 2.5), high: percentile(values, 97.5) }];
    }),
  ) as Record<keyof SizeScores, Range>;
}

const minus = (a: number | null, b: number | null) => (a === null || b === null ? null : a - b);

function gain(judge: GateRow[], scaled: GateRow[], samples: GateRow[][], key: "linesLogRatio" | "filesLogRatio"): Range {
  const perRepo = new Map<string, GateRow[]>();
  for (const r of scaled) perRepo.set(r.repo, [...(perRepo.get(r.repo) ?? []), r]);
  // The judge is compared on the same repos as its scaled copy in every resample.
  return rangeOf(judge, samples, (rows) => {
    const paired = rows === judge ? scaled : sameDraws(rows, perRepo);
    return minus(sizeScores(rows)[key], sizeScores(paired)[key]);
  });
}

function tunedReport(rows: GateRow[], samples: GateRow[][], grid: Cutoffs[]): GateReport["opus"]["tuned"] {
  const cutoffs = tuneCutoffs(rows, grid);
  const picks = samples.map((s) => tuneCutoffs(s, grid));
  const range = (key: Key): Range => {
    const values = series(picks.map((p) => p[key]));
    return { value: cutoffs[key], low: percentile(values, 2.5), high: percentile(values, 97.5) };
  };
  return { cutoffs, filesRange: range("files"), linesRange: range("lines"), heldOut: heldOutTuned(rows, grid) };
}

/** The gate on the train split: the multiplier and the cutoffs are always scored on repos they did not see. */
export function gateReport(rows: GateRow[], cutoffs: Cutoffs, grid: Cutoffs[], resamples = 1000): GateReport {
  const samples = resampleRepos(rows, resamples);
  const scaled = heldOutScaled(rows);
  const has = scaled.length > 0;
  const repos = [...new Set(rows.map((r) => r.repo))].sort();
  return {
    baseline: sizeScores(medianBaseline(rows, rows)),
    judge: scoreRanges(rows, samples),
    scaled: has ? scoreRanges(scaled, resampleRepos(scaled, resamples)) : undefined,
    linesGain: has ? gain(rows, scaled, samples, "linesLogRatio") : undefined,
    filesGain: has ? gain(rows, scaled, samples, "filesLogRatio") : undefined,
    multiplier: fitMultiplier(rows),
    repoMultipliers: Object.fromEntries(repos.map((repo) => [repo, fitMultiplier(rows.filter((r) => r.repo === repo))])),
    opus: {
      cutoffs,
      before: opusScore(rows, cutoffs),
      after: has ? opusScore(scaled, cutoffs) : undefined,
      tuned: tunedReport(rows, samples, grid),
    },
  };
}

export interface HoldoutGate {
  baseline: SizeScores;
  judge: SizeScores;
  scaled: SizeScores;
  multiplier: Multiplier;
  opus: { before: OpusScore; after: OpusScore };
}

/** The holdout, scored with a median and a multiplier learned from the train rows only. */
export function holdoutGate(train: GateRow[], holdout: GateRow[], cutoffs: Cutoffs): HoldoutGate {
  const multiplier = fitMultiplier(train);
  const scaled = applyMultiplier(holdout, multiplier);
  return {
    baseline: sizeScores(medianBaseline(train, holdout)),
    judge: sizeScores(holdout),
    scaled: sizeScores(scaled),
    multiplier,
    opus: { before: opusScore(holdout, cutoffs), after: opusScore(scaled, cutoffs) },
  };
}

export interface Rejudged {
  first: GateRow["pred"];
  second: GateRow["pred"];
}

export interface JudgeNoise {
  /** Pairs where both runs gave a line estimate. */
  n: number;
  /** Median |ln((second + 1) / (first + 1))| between two runs on the same ticket. */
  lines: number | null;
  files: number | null;
  /** Tickets where the two runs disagree about today's Opus rule. */
  opusFlips: number;
}

export function judgeNoise(pairs: Rejudged[], cutoffs: Cutoffs): JudgeNoise {
  const drift = (key: Key) =>
    pairs.flatMap(({ first, second }) =>
      first[key] === undefined || second[key] === undefined ? [] : [absLogRatio({ pred: second[key], actual: first[key] })],
    );
  const lines = drift("lines");
  const big = (pred: GateRow["pred"]) => routesBig({ repo: "", actual: { files: 0, lines: 0 }, pred }, cutoffs);
  return {
    n: lines.length,
    lines: median(series(lines)),
    files: median(series(drift("files"))),
    opusFlips: pairs.filter((p) => big(p.first) !== big(p.second)).length,
  };
}
