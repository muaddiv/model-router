// Calibration report: judge estimates vs merged-PR diffs. Holdout is never used to pick thresholds.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { judgeTicket, type Judged } from "../src/judge.ts";
import type { Complete } from "../src/llm.ts";
import type { RepoStats } from "../src/repo-stats.ts";
import type { Effort, Judgment } from "../src/router.ts";
import { defaultConfig, opusSignals } from "../src/router.ts";
import { gateReport, holdoutGate, judgeNoise, type Cutoffs, type GateReport, type GateRow, type HoldoutGate, type JudgeNoise } from "./gate.ts";
import { datasetRepos, type DatasetCase, type DatasetFile } from "./dataset.ts";
import {
  FILE_BANDS,
  LINE_BANDS,
  absLogRatio,
  confusion,
  fileBand,
  groupedFolds,
  groupWeights,
  holdoutSplit,
  lineBand,
  mean,
  median,
  percentileSummary,
  percentilesWithin,
  percentileWhere,
  series,
  share,
  spearman,
  type Percentiles,
  type Fold,
} from "./metrics.ts";
import { excludingCounts, excludingFileCount, type FileChange } from "./paths.ts";

export interface JudgeCacheEntry {
  ticketKey: string;
  judged?: Judged;
  error?: string;
}

export interface JudgeCache {
  /** Legacy single-repo header. Read so unprefixed keys can be attributed; not written on save. */
  repo?: string;
  /** Repos present in this cache. Written on save. */
  repos?: string[];
  entries: Record<string, JudgeCacheEntry>;
}

export interface ScaleAccuracy {
  coverage: number | null;
  n: number;
  medianAbsError: number | null;
  medianAbsLogRatio: number | null;
  spearman: number | null;
  /** Spearman after turning predictions and actuals into percentiles within their own repo. */
  spearmanWithinRepo: number | null;
  bandAgreement: number | null;
  confusion: ReturnType<typeof confusion>;
}

export interface SplitReport {
  n: number;
  judged: number;
  failures: number;
  distribution: {
    files: Percentiles;
    lines: Percentiles;
    linesExcludingLockfilesSnapshots: Percentiles;
    topLevelDirs: Percentiles;
    percentileOf15Files: number | null;
    percentileOf1000Lines: number | null;
    percentileOf1000LinesExcluding: number | null;
    shareFilesGe15: number | null;
    shareLinesGe1000: number | null;
    shareBoth: number | null;
    shareBothAndNeedsPlan: number | null;
  };
  filesAccuracy: ScaleAccuracy;
  linesAccuracy: ScaleAccuracy;
  filesAccuracyNoTests: ScaleAccuracy;
  linesAccuracyNoTests: ScaleAccuracy;
  lineActualSources: LineActualSources;
  /** Accuracy actuals (excluding lockfiles, snapshots and generated files) per repo. */
  sizeByRepo: Record<string, { n: number; files: Percentiles; lines: Percentiles }>;
  needsPlanBySize: Record<string, { n: number; needsPlanTrue: number; needsPlanFalse: number; missing: number }>;
  effortBySize: Record<string, Record<string, number>>;
}

export type LineActualSource = "perFile" | "excludingLockfilesSnapshots" | "raw";

export interface LineActualSources {
  perFile: number;
  excludingLockfilesSnapshots: number;
  raw: number;
}

export interface WhatIfRow {
  rule: "allThreeAnd" | "needsPlanAndFilesOrLines" | "filesAndLines";
  fileCutoff: number;
  lineCutoff: number;
  shareOpus: number | null;
  catchLargest5: number | null;
  catchLargest10: number | null;
}

export type FoldReport = { repos: string[] } & Pick<
  SplitReport,
  "n" | "judged" | "filesAccuracy" | "linesAccuracy" | "filesAccuracyNoTests" | "linesAccuracyNoTests"
>;

export type GroupReport = { label: string } & FoldReport;

export interface CalibrationReport {
  dataset: string;
  /** Display label: one repo, or every repo joined for a multi-repo file. */
  repo: string;
  /** Every repo in the dataset, in recorded order. */
  repos: string[];
  note: string;
  holdoutShare: number;
  /** Number of cases held out. Their metrics appear only when `holdout` is set. */
  holdoutN: number;
  train: SplitReport;
  /** Each fold holds whole repos out of the train split. */
  folds: FoldReport[];
  /** Train rows per language (and framework tag), then the rest of the pool without it. */
  languageGroups: GroupReport[];
  /** Train rows split by whether a bot wrote the closing PR. */
  authorGroups: GroupReport[];
  /** Baselines, multiplier and Opus scoring on the train split. */
  gate: GateReport;
  /** Present only with `scoreHoldout`. */
  holdoutGate?: HoldoutGate;
  /** Present only when cases were judged twice. */
  noise?: JudgeNoise;
  /** Present only when the run asked to score the holdout. */
  holdout?: SplitReport;
  whatIfTrainOnly: WhatIfRow[];
  failures: { repo: string; issueNumber: number; error: string }[];
  repoStatsFrom: string;
}

const NOTE =
  "What-if rows measure agreement with merged-PR diff size, not whether Sonnet would pass. There is no minTier ground truth. Holdout is the newest 20% by closedAt, is not used for the what-if table, and is scored only with --score-holdout.";

const FILE_CUTOFFS = [5, 8, 10, 15, 20];
const LINE_CUTOFFS = [200, 400, 700, 1000, 1500];
const EFFORTS: readonly Effort[] = ["xs", "s", "m", "l", "xl"];

export function ticketKey(c: DatasetCase): string {
  return `${c.issueNumber}\n${c.title}\n${c.body}`;
}

/** Cache and report maps key a case by its own repo plus issue number. */
export function cacheEntryKey(repo: string, issueNumber: number): string {
  return `${repo}#${issueNumber}`;
}

export function caseKey(c: Pick<DatasetCase, "repo" | "issueNumber">): string {
  return cacheEntryKey(c.repo, c.issueNumber);
}

export function cachePathFor(datasetPath: string): string {
  return datasetPath.replace(/\.json$/i, "") + ".judge-cache.json";
}

export function reportPathFor(datasetPath: string): string {
  return datasetPath.replace(/\.json$/i, "") + ".calibration.json";
}

const PREFIXED_KEY = /^[\w.-]+\/[\w.-]+#\d+$/;
const LEGACY_KEY = /^\d+$/;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

function reposFromKeys(entries: Record<string, JudgeCacheEntry>): string[] {
  const repos = new Set<string>();
  for (const key of Object.keys(entries)) {
    const repo = key.slice(0, key.lastIndexOf("#"));
    if (REPO_NAME.test(repo)) repos.add(repo);
  }
  return [...repos].sort();
}

/**
 * Load a judge cache. Hits are keyed by `repo#issueNumber`, so the file header
 * is not used to accept or reject the cache. Legacy entries keyed only by issue
 * number belong to the cache file's `repo`. Reading does not rewrite the file.
 */
export function loadCache(path: string): JudgeCache {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as JudgeCache;
    return normalizeCache(raw);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { entries: {} };
}

/** The key an entry belongs under, or undefined when a legacy key has no repo to attribute it to. */
function migratedKey(key: string, legacyRepo: string | undefined): string | undefined {
  if (PREFIXED_KEY.test(key)) return key;
  if (LEGACY_KEY.test(key) && legacyRepo) return cacheEntryKey(legacyRepo, Number(key));
  return undefined;
}

function normalizeCache(raw: JudgeCache): JudgeCache {
  const incoming = raw.entries && typeof raw.entries === "object" ? raw.entries : {};
  const legacyRepo = typeof raw.repo === "string" && REPO_NAME.test(raw.repo) ? raw.repo : undefined;
  const entries: Record<string, JudgeCacheEntry> = {};
  for (const [key, entry] of Object.entries(incoming)) {
    const target = migratedKey(key, legacyRepo);
    if (target) entries[target] = entry;
  }
  return { entries };
}

export function saveCache(path: string, cache: JudgeCache): void {
  mkdirSync(dirname(path), { recursive: true });
  const repos = reposFromKeys(cache.entries);
  const body: JudgeCache = { repos, entries: cache.entries };
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return out;
}

export interface JudgeRun {
  repo: string;
  issueNumber: number;
  judged?: Judged;
  error?: string;
  cached: boolean;
}

export interface JudgeOpts {
  cache: JudgeCache;
  cachePath: string;
  concurrency: number;
  stats?: RepoStats;
  log?: (msg: string) => void;
  timeoutMs?: number;
}

function cacheHit(c: DatasetCase, opts: JudgeOpts): JudgeRun | undefined {
  const hit = opts.cache.entries[caseKey(c)];
  if (!hit) return undefined;
  if (hit.ticketKey !== ticketKey(c)) return undefined;
  if (!hit.judged) return undefined;
  return { repo: c.repo, issueNumber: c.issueNumber, judged: hit.judged, cached: true };
}

function remember(c: DatasetCase, opts: JudgeOpts, entry: JudgeCacheEntry): void {
  opts.cache.entries[caseKey(c)] = entry;
  saveCache(opts.cachePath, opts.cache);
}

const JUDGE_TIMEOUT_MS = 180_000;

async function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function judgeOne(c: DatasetCase, complete: Complete, opts: JudgeOpts): Promise<JudgeRun> {
  const cached = cacheHit(c, opts);
  if (cached) return cached;
  try {
    const judged = await withTimeout(
      judgeTicket({ title: c.title, body: c.body }, complete, opts.stats),
      opts.timeoutMs ?? JUDGE_TIMEOUT_MS,
      `judge ${caseKey(c)}`,
    );
    if (!judged) {
      remember(c, opts, { ticketKey: ticketKey(c), error: "judge returned no judgment" });
      return { repo: c.repo, issueNumber: c.issueNumber, error: "judge returned no judgment", cached: false };
    }
    remember(c, opts, { ticketKey: ticketKey(c), judged });
    return { repo: c.repo, issueNumber: c.issueNumber, judged, cached: false };
  } catch (e) {
    const error = (e as Error).message;
    remember(c, opts, { ticketKey: ticketKey(c), error });
    return { repo: c.repo, issueNumber: c.issueNumber, error, cached: false };
  }
}

export async function judgeCases(cases: DatasetCase[], complete: Complete, opts: JudgeOpts): Promise<JudgeRun[]> {
  let done = 0;
  return mapPool(cases, opts.concurrency, async (c) => {
    const run = await judgeOne(c, complete, opts);
    done++;
    if (done % 10 === 0 || done === cases.length) opts.log?.(`progress: judged ${done}/${cases.length}`);
    return run;
  });
}

function sizeBin(c: DatasetCase): string {
  if (c.changedLines < 30) return "lines <30";
  if (c.changedLines < 200) return "lines 30-199";
  if (c.changedLines < 1000) return "lines 200-999";
  return "lines 1000+";
}

interface Pair {
  repo: string;
  pred: number;
  actual: number;
}

interface AccuracyInput {
  pairs: Pair[];
  coverageN: number;
  total: number;
  band: (n: number) => string;
  bands: readonly string[];
}

function spearmanWithinRepo(pairs: Pair[], weights: number[]): number | null {
  const repos = pairs.map((p) => p.repo);
  return spearman(
    percentilesWithin(series(pairs.map((p) => p.pred)), repos),
    percentilesWithin(series(pairs.map((p) => p.actual)), repos),
    weights,
  );
}

/** Every metric weights a row by 1 / (rows from its repo), so no repo counts for more than another. */
function accuracy(input: AccuracyInput): ScaleAccuracy {
  const weights = groupWeights(input.pairs.map((p) => p.repo));
  const bands = input.pairs.map((p) => ({ actual: input.band(p.actual), predicted: input.band(p.pred) }));
  return {
    coverage: share({ n: input.coverageN, d: input.total }),
    n: input.pairs.length,
    medianAbsError: median(series(input.pairs.map((p) => Math.abs(p.pred - p.actual))), weights),
    medianAbsLogRatio: median(series(input.pairs.map((p) => absLogRatio(p))), weights),
    spearman: spearman(series(input.pairs.map((p) => p.pred)), series(input.pairs.map((p) => p.actual)), weights),
    spearmanWithinRepo: spearmanWithinRepo(input.pairs, weights),
    bandAgreement: mean(series(bands.map((b) => Number(b.actual === b.predicted))), weights),
    confusion: confusion(input.bands, bands),
  };
}

interface Accumulators {
  filePairs: Pair[];
  linePairs: Pair[];
  filePairsNoTests: Pair[];
  linePairsNoTests: Pair[];
  filesEmitted: number;
  linesEmitted: number;
  bothAndPlan: number;
  needsPlanBySize: SplitReport["needsPlanBySize"];
  effortBySize: SplitReport["effortBySize"];
}

const emptyAcc = (): Accumulators => ({
  filePairs: [],
  linePairs: [],
  filePairsNoTests: [],
  linePairsNoTests: [],
  filesEmitted: 0,
  linesEmitted: 0,
  bothAndPlan: 0,
  needsPlanBySize: {},
  effortBySize: {},
});

const fileLines = (f: { additions: number; deletions: number }): number =>
  (Number(f.additions) || 0) + (Number(f.deletions) || 0);

/** Per-file rows are usable only when present and not flagged incomplete. */
export function perFileLinesUsable(c: DatasetCase): boolean {
  if (c.filesComplete === false) return false;
  if (!Array.isArray(c.changedFiles) || c.changedFiles.length === 0) return false;
  if (c.filesComplete === true) return true;
  const lines = c.changedFiles.reduce((s, f) => s + fileLines(f), 0);
  return c.changedFiles.length === c.filesTouched && lines === c.changedLines;
}

export function lineActualSource(c: DatasetCase): LineActualSource {
  if (perFileLinesUsable(c)) return "perFile";
  if (typeof c.changedLinesExcludingLockfilesSnapshots === "number") {
    return "excludingLockfilesSnapshots";
  }
  return "raw";
}

function asFileChanges(files: NonNullable<DatasetCase["changedFiles"]>): FileChange[] {
  return files.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions }));
}

/**
 * File actuals come from `changedPaths` at report time so generated files can drop
 * without renaming stored `*ExcludingLockfilesSnapshots` fields. Paths must list
 * every raw file; otherwise fall back to the stored excluding count, then raw.
 * Line actuals use per-file rows when those rows are present and complete, so
 * generated files (and tests, in the no-tests view) can drop. Otherwise lines
 * fall back to the stored excluding-lockfiles/snapshots total, then raw.
 */
export function accuracyActuals(
  c: DatasetCase,
  excludeTests: boolean,
): { files: number; lines: number; lineSource: LineActualSource } {
  const lineSource = lineActualSource(c);
  if (lineSource === "perFile") {
    const counts = excludingCounts(asFileChanges(c.changedFiles!), { excludeTests });
    return { files: counts.filesTouched, lines: counts.changedLines, lineSource };
  }
  const lines =
    lineSource === "excludingLockfilesSnapshots" ? c.changedLinesExcludingLockfilesSnapshots! : c.changedLines;
  const paths = c.changedPaths;
  if (Array.isArray(paths) && paths.length === c.filesTouched) {
    return { files: excludingFileCount(paths, { excludeTests }), lines, lineSource };
  }
  return { files: c.filesTouchedExcludingLockfilesSnapshots ?? c.filesTouched, lines, lineSource };
}

function countLineSources(cases: DatasetCase[]): LineActualSources {
  const out: LineActualSources = { perFile: 0, excludingLockfilesSnapshots: 0, raw: 0 };
  for (const c of cases) out[lineActualSource(c)]++;
  return out;
}

function ensureBin(acc: Accumulators, bin: string): void {
  acc.needsPlanBySize[bin] ??= { n: 0, needsPlanTrue: 0, needsPlanFalse: 0, missing: 0 };
  acc.effortBySize[bin] ??= Object.fromEntries([...EFFORTS, "missing"].map((e) => [e, 0]));
}

function tallyMissing(acc: Accumulators, bin: string): void {
  acc.needsPlanBySize[bin]!.missing++;
  acc.effortBySize[bin]!.missing! += 1;
}

function tallyPlan(acc: Accumulators, bin: string, needsPlan: boolean | undefined): void {
  if (needsPlan === true) acc.needsPlanBySize[bin]!.needsPlanTrue++;
  else if (needsPlan === false) acc.needsPlanBySize[bin]!.needsPlanFalse++;
  else acc.needsPlanBySize[bin]!.missing++;
}

function tallyJudged(acc: Accumulators, c: DatasetCase, j: Judgment, bin: string): void {
  tallyPlan(acc, bin, j.needsPlan);
  acc.effortBySize[bin]![j.effort] = (acc.effortBySize[bin]![j.effort] ?? 0) + 1;
  const withTests = accuracyActuals(c, false);
  const noTests = accuracyActuals(c, true);
  if (j.filesTouched !== undefined) {
    acc.filesEmitted++;
    acc.filePairs.push({ repo: c.repo, pred: j.filesTouched, actual: withTests.files });
    acc.filePairsNoTests.push({ repo: c.repo, pred: j.filesTouched, actual: noTests.files });
  }
  if (j.changedLines !== undefined) {
    acc.linesEmitted++;
    acc.linePairs.push({ repo: c.repo, pred: j.changedLines, actual: withTests.lines });
    acc.linePairsNoTests.push({ repo: c.repo, pred: j.changedLines, actual: noTests.lines });
  }
}

function bothAndPlan(c: DatasetCase, j: Judgment | undefined): boolean {
  if (c.filesTouched < 15) return false;
  if (c.changedLines < 1000) return false;
  return j?.needsPlan === true;
}

function tallyCase(acc: Accumulators, c: DatasetCase, j: Judgment | undefined): void {
  const bin = sizeBin(c);
  ensureBin(acc, bin);
  acc.needsPlanBySize[bin]!.n++;
  if (!j) tallyMissing(acc, bin);
  else tallyJudged(acc, c, j, bin);
  if (bothAndPlan(c, j)) acc.bothAndPlan++;
}

function distributionOf(cases: DatasetCase[], bothAndPlan: number): SplitReport["distribution"] {
  const files = series(cases.map((c) => c.filesTouched));
  const lines = series(cases.map((c) => c.changedLines));
  const linesEx = series(cases.map((c) => c.changedLinesExcludingLockfilesSnapshots ?? c.changedLines));
  const dirs = series(cases.map((c) => c.topLevelDirs.length));
  const n = cases.length;
  return {
    files: percentileSummary(files),
    lines: percentileSummary(lines),
    linesExcludingLockfilesSnapshots: percentileSummary(linesEx),
    topLevelDirs: percentileSummary(dirs),
    percentileOf15Files: percentileWhere(files, 15),
    percentileOf1000Lines: percentileWhere(lines, 1000),
    percentileOf1000LinesExcluding: percentileWhere(linesEx, 1000),
    shareFilesGe15: share({ n: cases.filter((c) => c.filesTouched >= 15).length, d: n }),
    shareLinesGe1000: share({ n: cases.filter((c) => c.changedLines >= 1000).length, d: n }),
    shareBoth: share({ n: cases.filter((c) => c.filesTouched >= 15 && c.changedLines >= 1000).length, d: n }),
    shareBothAndNeedsPlan: share({ n: bothAndPlan, d: n }),
  };
}

function sizeByRepo(cases: DatasetCase[]): SplitReport["sizeByRepo"] {
  const repos = [...new Set(cases.map((c) => c.repo))].sort();
  return Object.fromEntries(
    repos.map((repo) => {
      const actuals = cases.filter((c) => c.repo === repo).map((c) => accuracyActuals(c, false));
      const files = percentileSummary(series(actuals.map((a) => a.files)));
      const lines = percentileSummary(series(actuals.map((a) => a.lines)));
      return [repo, { n: actuals.length, files, lines }];
    }),
  );
}

function splitReport(cases: DatasetCase[], runs: Map<string, JudgeRun>): SplitReport {
  const acc = emptyAcc();
  for (const c of cases) tallyCase(acc, c, runs.get(caseKey(c))?.judged?.judgment);
  const judged = cases.filter((c) => runs.get(caseKey(c))?.judged).length;
  return {
    n: cases.length,
    judged,
    failures: cases.length - judged,
    distribution: distributionOf(cases, acc.bothAndPlan),
    filesAccuracy: accuracy({ pairs: acc.filePairs, coverageN: acc.filesEmitted, total: cases.length, band: fileBand, bands: FILE_BANDS }),
    linesAccuracy: accuracy({ pairs: acc.linePairs, coverageN: acc.linesEmitted, total: cases.length, band: lineBand, bands: LINE_BANDS }),
    filesAccuracyNoTests: accuracy({ pairs: acc.filePairsNoTests, coverageN: acc.filesEmitted, total: cases.length, band: fileBand, bands: FILE_BANDS }),
    linesAccuracyNoTests: accuracy({ pairs: acc.linePairsNoTests, coverageN: acc.linesEmitted, total: cases.length, band: lineBand, bands: LINE_BANDS }),
    lineActualSources: countLineSources(cases),
    sizeByRepo: sizeByRepo(cases),
    needsPlanBySize: acc.needsPlanBySize,
    effortBySize: acc.effortBySize,
  };
}

interface OpusInput {
  judgment: Judgment | undefined;
  rule: WhatIfRow["rule"];
  fileCutoff: number;
  lineCutoff: number;
}

interface ScaleGuess {
  filesTouched: number;
  changedLines: number;
  needsPlan: boolean | undefined;
}

function scaleGuess(j: Judgment | undefined): ScaleGuess | undefined {
  if (!j) return undefined;
  if (j.filesTouched === undefined) return undefined;
  if (j.changedLines === undefined) return undefined;
  return { filesTouched: j.filesTouched, changedLines: j.changedLines, needsPlan: j.needsPlan };
}

function sizeHit(scale: ScaleGuess, input: OpusInput): { files: boolean; lines: boolean } {
  return { files: scale.filesTouched >= input.fileCutoff, lines: scale.changedLines >= input.lineCutoff };
}

function routesOpus(input: OpusInput): boolean {
  const scale = scaleGuess(input.judgment);
  if (!scale) return false;
  const hit = sizeHit(scale, input);
  if (input.rule === "filesAndLines") return hit.files && hit.lines;
  if (scale.needsPlan !== true) return false;
  if (input.rule === "allThreeAnd") return hit.files && hit.lines;
  return hit.files || hit.lines;
}

function largestShare(cases: DatasetCase[], frac: number): Set<string> {
  const n = Math.max(1, Math.round(cases.length * frac));
  return new Set(
    cases
      .slice()
      .sort((a, b) => b.changedLines - a.changedLines || b.filesTouched - a.filesTouched)
      .slice(0, Math.min(n, cases.length))
      .map((c) => caseKey(c)),
  );
}

interface WhatIfCtx {
  train: DatasetCase[];
  runs: Map<string, JudgeRun>;
  top5: Set<string>;
  top10: Set<string>;
}

function whatIfRow(ctx: WhatIfCtx, rule: WhatIfRow["rule"], fileCutoff: number, lineCutoff: number): WhatIfRow {
  const hit = ctx.train.filter((c) =>
    routesOpus({ judgment: ctx.runs.get(caseKey(c))?.judged?.judgment, rule, fileCutoff, lineCutoff }),
  );
  const catchOf = (set: Set<string>) => share({ n: hit.filter((c) => set.has(caseKey(c))).length, d: set.size });
  return {
    rule,
    fileCutoff,
    lineCutoff,
    shareOpus: share({ n: hit.length, d: ctx.train.length }),
    catchLargest5: catchOf(ctx.top5),
    catchLargest10: catchOf(ctx.top10),
  };
}

export function whatIf(train: DatasetCase[], runs: Map<string, JudgeRun>): WhatIfRow[] {
  const ctx: WhatIfCtx = { train, runs, top5: largestShare(train, 0.05), top10: largestShare(train, 0.1) };
  const rules: WhatIfRow["rule"][] = ["allThreeAnd", "needsPlanAndFilesOrLines", "filesAndLines"];
  return rules.flatMap((rule) => FILE_CUTOFFS.flatMap((fileCutoff) => LINE_CUTOFFS.map((lineCutoff) => whatIfRow(ctx, rule, fileCutoff, lineCutoff))));
}

function foldReport(fold: Fold<DatasetCase>, runs: Map<string, JudgeRun>): FoldReport {
  const { n, judged, filesAccuracy, linesAccuracy, filesAccuracyNoTests, linesAccuracyNoTests } = splitReport(fold.cases, runs);
  return { repos: fold.repos, n, judged, filesAccuracy, linesAccuracy, filesAccuracyNoTests, linesAccuracyNoTests };
}

/** Framework tags are ours, not GitHub's, so a repo can carry one on top of its language. */
const FRAMEWORKS: Record<string, string> = { "mui/material-ui": "React" };

function groupReport(label: string, cases: DatasetCase[], runs: Map<string, JudgeRun>): GroupReport {
  const repos = [...new Set(cases.map((c) => c.repo))].sort();
  return { label, ...foldReport({ repos, cases }, runs) };
}

function uniqueSorted(values: (string | undefined)[]): string[] {
  return [...new Set(values.filter((v): v is string => !!v))].sort();
}

function languageGroups(cases: DatasetCase[], runs: Map<string, JudgeRun>): GroupReport[] {
  const tagged = [
    ...uniqueSorted(cases.map((c) => c.language)).map((name) => ({ name, has: (c: DatasetCase) => c.language === name })),
    ...uniqueSorted(cases.map((c) => FRAMEWORKS[c.repo])).map((name) => ({
      name: `${name} (framework)`,
      has: (c: DatasetCase) => FRAMEWORKS[c.repo] === name,
    })),
  ];
  return tagged.flatMap(({ name, has }) =>
    [groupReport(name, cases.filter(has), runs), groupReport(`all but ${name}`, cases.filter((c) => !has(c)), runs)].filter((g) => g.n > 0),
  );
}

function authorGroups(cases: DatasetCase[], runs: Map<string, JudgeRun>): GroupReport[] {
  const kinds: [string, boolean | undefined][] = [["botAuthored", true], ["human", false], ["unknown author", undefined]];
  return kinds.map(([label, bot]) => groupReport(label, cases.filter((c) => c.botAuthored === bot), runs)).filter((g) => g.n > 0);
}

export interface ReportOpts {
  repoStatsFrom?: string;
  scoreHoldout?: boolean;
  /** Second judge runs of some of the same cases, to measure judge noise. */
  rejudged?: JudgeRun[];
}

const TODAY: Cutoffs = { files: defaultConfig.judgeOpusFiles, lines: defaultConfig.judgeOpusLines };
const CUTOFF_GRID: Cutoffs[] = [TODAY, ...FILE_CUTOFFS.flatMap((files) => LINE_CUTOFFS.map((lines) => ({ files, lines })))];

const NO_SIZE_CUTOFFS = { ...defaultConfig, judgeOpusFiles: Infinity, judgeOpusLines: Infinity };
const predOf = (j: Judgment): GateRow["pred"] => ({ files: j.filesTouched, lines: j.changedLines, otherSignals: opusSignals(j, NO_SIZE_CUTOFFS).length });

/** Judged cases only, so every method in the gate is scored on the same rows. */
function gateRows(cases: DatasetCase[], runs: Map<string, JudgeRun>): GateRow[] {
  return cases.flatMap((c) => {
    const j = runs.get(caseKey(c))?.judged?.judgment;
    if (!j) return [];
    const { files, lines } = accuracyActuals(c, false);
    return [{ repo: c.repo, actual: { files, lines }, pred: predOf(j) }];
  });
}

function noiseOf(rejudged: JudgeRun[], runs: Map<string, JudgeRun>): JudgeNoise {
  const pairs = rejudged.flatMap((second) => {
    const first = runs.get(cacheEntryKey(second.repo, second.issueNumber))?.judged?.judgment;
    return first && second.judged ? [{ first: predOf(first), second: predOf(second.judged.judgment) }] : [];
  });
  return judgeNoise(pairs, TODAY);
}

/** `n` cases spread evenly through the train split in repo and issue order, so a rerun picks the same ones. */
export function noiseSample(cases: DatasetCase[], n: number): DatasetCase[] {
  const train = holdoutSplit(cases).train.sort((a, b) => a.repo.localeCompare(b.repo) || a.issueNumber - b.issueNumber);
  const take = Math.min(n, train.length);
  return Array.from({ length: take }, (_, i) => train[Math.floor((i * train.length) / take)]!);
}

export function buildReport(datasetPath: string, data: DatasetFile, runs: JudgeRun[], opts: ReportOpts = {}): CalibrationReport {
  const byCase = new Map(runs.map((r) => [cacheEntryKey(r.repo, r.issueNumber), r]));
  const { train, holdout } = holdoutSplit(data.cases);
  const repos = datasetRepos(data);
  return {
    dataset: datasetPath,
    repo: repos.join(", "),
    repos,
    note: NOTE,
    holdoutShare: 0.2,
    holdoutN: holdout.length,
    train: splitReport(train, byCase),
    folds: groupedFolds(train).map((f) => foldReport(f, byCase)),
    languageGroups: languageGroups(train, byCase),
    authorGroups: authorGroups(train, byCase),
    gate: gateReport(gateRows(train, byCase), TODAY, CUTOFF_GRID),
    ...(opts.scoreHoldout
      ? { holdout: splitReport(holdout, byCase), holdoutGate: holdoutGate(gateRows(train, byCase), gateRows(holdout, byCase), TODAY) }
      : {}),
    ...(opts.rejudged?.length ? { noise: noiseOf(opts.rejudged, byCase) } : {}),
    whatIfTrainOnly: whatIf(train, byCase),
    failures: runs.filter((r) => r.error).map((r) => ({ repo: r.repo, issueNumber: r.issueNumber, error: r.error! })),
    repoStatsFrom: opts.repoStatsFrom ?? "none",
  };
}

export { renderMarkdown } from "./report-md.ts";

export function writeReportJson(path: string, report: CalibrationReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}
