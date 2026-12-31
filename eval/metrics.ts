// Calibration metrics. Pure functions, no I/O.

export interface Series {
  values: number[];
}

export const series = (values: number[]): Series => ({ values });

export function sortedCopy(xs: Series): Series {
  return series(xs.values.slice().sort((a, b) => a - b));
}

/** Nearest-rank percentile. `p` is 0-100. Empty input returns null. */
export function percentile(xs: Series, p: number): number | null {
  if (!xs.values.length) return null;
  const s = sortedCopy(xs).values;
  const rank = Math.ceil((p / 100) * s.length) - 1;
  return s[Math.max(0, Math.min(s.length - 1, rank))]!;
}

export interface Percentiles {
  p50: number | null;
  p75: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
}

export function percentileSummary(xs: Series): Percentiles {
  return { p50: percentile(xs, 50), p75: percentile(xs, 75), p90: percentile(xs, 90), p95: percentile(xs, 95), p99: percentile(xs, 99) };
}

/** Empirical CDF: share of values <= `cutoff`, as a 0-100 percentile. */
export function percentileWhere(xs: Series, cutoff: number): number | null {
  if (!xs.values.length) return null;
  return (100 * xs.values.filter((x) => x <= cutoff).length) / xs.values.length;
}

const equalWeights = (xs: Series): number[] => xs.values.map(() => 1);

const total = (values: number[]): number => values.reduce((a, b) => a + b, 0);

/** One weight per row, so that every group's rows add up to 1. */
export function groupWeights(groups: string[]): number[] {
  const size = new Map<string, number>();
  for (const g of groups) size.set(g, (size.get(g) ?? 0) + 1);
  return groups.map((g) => 1 / size.get(g)!);
}

/** Weighted nearest-rank median: the first value that reaches half the total weight. */
export function median(xs: Series, weights = equalWeights(xs)): number | null {
  const sorted = xs.values.map((v, i) => ({ v, w: weights[i]! })).sort((a, b) => a.v - b.v);
  // The tolerance absorbs float error in sums of fractions.
  const half = total(weights) / 2 - 1e-9;
  let seen = 0;
  return sorted.find((x) => (seen += x.w) >= half)?.v ?? null;
}

export function mean(xs: Series, weights = equalWeights(xs)): number | null {
  if (!xs.values.length) return null;
  return total(xs.values.map((v, i) => v * weights[i]!)) / total(weights);
}

interface Ranked {
  v: number;
  i: number;
}

function tieEnd(idx: Ranked[], start: number): number {
  let j = start;
  while (j + 1 < idx.length && idx[j + 1]!.v === idx[start]!.v) j++;
  return j;
}

/**
 * Average ranks, 1-based, ties share the mean of the ranks they occupy. With
 * weights, a rank is the weight below the value plus half the tied weight.
 */
export function ranks(xs: Series, weights = equalWeights(xs)): Series {
  const idx = xs.values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const out = Array(xs.values.length).fill(0) as number[];
  let below = 0;
  for (let i = 0; i < idx.length; ) {
    const j = tieEnd(idx, i);
    const tied = total(idx.slice(i, j + 1).map((x) => weights[x.i]!));
    const avg = below + (tied + 1) / 2;
    below += tied;
    for (let k = i; k <= j; k++) out[idx[k]!.i] = avg;
    i = j + 1;
  }
  return series(out);
}

const isConstant = (xs: Series): boolean => xs.values.every((v) => v === xs.values[0]);

function pearson(a: Series, b: Series, weights: number[]): number | null {
  if (a.values.length !== b.values.length || a.values.length < 2) return null;
  // A constant series has no correlation. Weighted means are inexact, so the zero-variance check below can miss it.
  if (isConstant(a) || isConstant(b)) return null;
  const ma = mean(a, weights)!;
  const mb = mean(b, weights)!;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.values.length; i++) {
    const xa = a.values[i]! - ma;
    const xb = b.values[i]! - mb;
    const w = weights[i]!;
    num += w * xa * xb;
    da += w * xa * xa;
    db += w * xb * xb;
  }
  if (da === 0 || db === 0) return null;
  return num / Math.sqrt(da * db);
}

export function spearman(a: Series, b: Series, weights = equalWeights(a)): number | null {
  if (a.values.length !== b.values.length || a.values.length < 2) return null;
  return pearson(ranks(a, weights), ranks(b, weights), weights);
}

/**
 * Each value's percentile (0-100] among the values that share its group, ties
 * averaged. It removes the size difference between repos.
 */
export function percentilesWithin(xs: Series, groups: string[]): Series {
  const members = new Map<string, number[]>();
  groups.forEach((g, i) => members.set(g, [...(members.get(g) ?? []), i]));
  const out = Array(xs.values.length).fill(0) as number[];
  for (const idx of members.values()) {
    const ranked = ranks(series(idx.map((i) => xs.values[i]!))).values;
    idx.forEach((i, k) => (out[i] = (100 * ranked[k]!) / idx.length));
  }
  return series(out);
}

export type FileBand = "1" | "2-3" | "4-7" | "8+";
export type LineBand = "<30" | "30-199" | "200-999" | "1000+";

export const FILE_BANDS: readonly FileBand[] = ["1", "2-3", "4-7", "8+"];
export const LINE_BANDS: readonly LineBand[] = ["<30", "30-199", "200-999", "1000+"];

export function fileBand(n: number): FileBand {
  if (n <= 1) return "1";
  if (n <= 3) return "2-3";
  if (n <= 7) return "4-7";
  return "8+";
}

export function lineBand(n: number): LineBand {
  if (n < 30) return "<30";
  if (n < 200) return "30-199";
  if (n < 1000) return "200-999";
  return "1000+";
}

export interface BandPair<B extends string> {
  actual: B;
  predicted: B;
}

export interface Confusion<B extends string> {
  bands: readonly B[];
  matrix: Record<B, Record<B, number>>;
  agree: number;
  total: number;
  agreement: number | null;
}

function emptyMatrix<B extends string>(bands: readonly B[]): Record<B, Record<B, number>> {
  return Object.fromEntries(bands.map((a) => [a, Object.fromEntries(bands.map((p) => [p, 0]))])) as Record<B, Record<B, number>>;
}

export function confusion<B extends string>(bands: readonly B[], pairs: BandPair<B>[]): Confusion<B> {
  const matrix = emptyMatrix(bands);
  let agree = 0;
  for (const pair of pairs) {
    matrix[pair.actual]![pair.predicted]! += 1;
    if (pair.actual === pair.predicted) agree++;
  }
  return { bands, matrix, agree, total: pairs.length, agreement: pairs.length ? agree / pairs.length : null };
}

export interface DatedCase {
  closedAt: string;
  issueNumber: number;
  repo?: string;
}

/** Newest `share` of cases by closedAt, pooled across repos, go to holdout. Ties break by repo, then issue number. */
export function holdoutSplit<T extends DatedCase>(cases: T[], share = 0.2): { train: T[]; holdout: T[] } {
  const ordered = cases.slice().sort((a, b) => a.closedAt.localeCompare(b.closedAt) || (a.repo ?? "").localeCompare(b.repo ?? "") || a.issueNumber - b.issueNumber);
  if (ordered.length < 2) return { train: ordered, holdout: [] };
  const nHold = Math.max(1, Math.round(ordered.length * share));
  const cut = Math.max(1, ordered.length - nHold);
  return { train: ordered.slice(0, cut), holdout: ordered.slice(cut) };
}

export interface Fold<T> {
  repos: string[];
  cases: T[];
}

/**
 * Grouped CV folds: every repo lands whole in exactly one fold. Largest repos are
 * placed first into the smallest fold, so fold sizes stay close. With fewer than
 * `k` repos there is one fold per repo.
 */
export function groupedFolds<T extends { repo: string }>(cases: T[], k = 5): Fold<T>[] {
  const byRepo = new Map<string, T[]>();
  for (const c of cases) byRepo.set(c.repo, [...(byRepo.get(c.repo) ?? []), c]);
  const groups = [...byRepo].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b));
  const folds: Fold<T>[] = Array.from({ length: Math.min(k, groups.length) }, () => ({ repos: [], cases: [] }));
  for (const [repo, group] of groups) {
    const smallest = folds.reduce((best, f) => (f.cases.length < best.cases.length ? f : best));
    smallest.repos.push(repo);
    smallest.cases.push(...group);
  }
  return folds;
}

export interface RatioInput {
  pred: number;
  actual: number;
}

export function absLogRatio(input: RatioInput): number {
  return Math.abs(Math.log((input.pred + 1) / (input.actual + 1)));
}

export interface ShareInput {
  n: number;
  d: number;
}

export function share(input: ShareInput): number | null {
  return input.d ? input.n / input.d : null;
}
