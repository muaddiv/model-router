// Calibration report: judge estimates vs merged-PR diffs. Holdout is never used to pick thresholds.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { judgeTicket, type Judged } from "../src/judge.ts";
import type { Complete } from "../src/llm.ts";
import type { RepoStats } from "../src/repo-stats.ts";
import type { Effort, Judgment } from "../src/router.ts";
import type { DatasetCase, DatasetFile } from "./dataset.ts";
import {
  FILE_BANDS,
  LINE_BANDS,
  absLogRatio,
  confusion,
  fileBand,
  holdoutSplit,
  lineBand,
  median,
  percentileSummary,
  percentileWhere,
  share,
  spearman,
} from "./metrics.ts";

export interface JudgeCacheEntry {
  ticketKey: string;
  judged?: Judged;
  error?: string;
}

export interface JudgeCache {
  repo: string;
  entries: Record<string, JudgeCacheEntry>;
}

export interface ScaleAccuracy {
  coverage: number | null;
  n: number;
  medianAbsError: number | null;
  medianAbsLogRatio: number | null;
  spearman: number | null;
  bandAgreement: number | null;
  confusion: ReturnType<typeof confusion>;
}

export interface SplitReport {
  n: number;
  judged: number;
  failures: number;
  distribution: {
    files: ReturnType<typeof percentileSummary>;
    lines: ReturnType<typeof percentileSummary>;
    linesExcludingLockfilesSnapshots: ReturnType<typeof percentileSummary>;
    topLevelDirs: ReturnType<typeof percentileSummary>;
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
  needsPlanBySize: Record<string, { n: number; needsPlanTrue: number; needsPlanFalse: number; missing: number }>;
  effortBySize: Record<string, Record<string, number>>;
}

export interface WhatIfRow {
  rule: "allThreeAnd" | "needsPlanAndFilesOrLines" | "filesAndLines";
  fileCutoff: number;
  lineCutoff: number;
  shareOpus: number | null;
  catchLargest5: number | null;
  catchLargest10: number | null;
}

export interface CalibrationReport {
  dataset: string;
  repo: string;
  note: string;
  holdoutShare: number;
  train: SplitReport;
  holdout: SplitReport;
  whatIfTrainOnly: WhatIfRow[];
  failures: { issueNumber: number; error: string }[];
}

const NOTE =
  "What-if rows measure agreement with merged-PR diff size, not whether Sonnet would pass. There is no minTier ground truth. Holdout is the newest 20% by closedAt and is not used for the what-if table.";

const FILE_CUTOFFS = [5, 8, 10, 15, 20];
const LINE_CUTOFFS = [200, 400, 700, 1000, 1500];
const EFFORTS: readonly Effort[] = ["xs", "s", "m", "l", "xl"];

export function ticketKey(c: DatasetCase): string {
  return `${c.issueNumber}\n${c.title}\n${c.body}`;
}

export function cachePathFor(datasetPath: string): string {
  return datasetPath.replace(/\.json$/i, "") + ".judge-cache.json";
}

export function reportPathFor(datasetPath: string): string {
  return datasetPath.replace(/\.json$/i, "") + ".calibration.json";
}

export function loadCache(path: string, repo: string): JudgeCache {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as JudgeCache;
    if (raw.repo === repo && raw.entries) return raw;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { repo, entries: {} };
}

export function saveCache(path: string, cache: JudgeCache): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cache, null, 2)}\n`);
}

async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return out;
}

export interface JudgeRun {
  issueNumber: number;
  judged?: Judged;
  error?: string;
  cached: boolean;
}

export async function judgeCases(
  cases: DatasetCase[],
  complete: Complete,
  opts: { cache: JudgeCache; cachePath: string; concurrency: number; stats?: RepoStats },
): Promise<JudgeRun[]> {
  return mapPool(cases, opts.concurrency, async (c) => {
    const key = String(c.issueNumber);
    const hit = opts.cache.entries[key];
    if (hit && hit.ticketKey === ticketKey(c) && hit.judged) {
      return { issueNumber: c.issueNumber, judged: hit.judged, cached: true };
    }
    try {
      const judged = await judgeTicket({ title: c.title, body: c.body }, complete, opts.stats);
      if (!judged) {
        opts.cache.entries[key] = { ticketKey: ticketKey(c), error: "judge returned no judgment" };
        saveCache(opts.cachePath, opts.cache);
        return { issueNumber: c.issueNumber, error: "judge returned no judgment", cached: false };
      }
      opts.cache.entries[key] = { ticketKey: ticketKey(c), judged };
      saveCache(opts.cachePath, opts.cache);
      return { issueNumber: c.issueNumber, judged, cached: false };
    } catch (e) {
      const error = (e as Error).message;
      opts.cache.entries[key] = { ticketKey: ticketKey(c), error };
      saveCache(opts.cachePath, opts.cache);
      return { issueNumber: c.issueNumber, error, cached: false };
    }
  });
}

function sizeBin(c: DatasetCase): string {
  if (c.changedLines < 30) return "lines <30";
  if (c.changedLines < 200) return "lines 30-199";
  if (c.changedLines < 1000) return "lines 200-999";
  return "lines 1000+";
}

function accuracy(
  pairs: { pred: number; actual: number }[],
  coverageN: number,
  total: number,
  band: (n: number) => string,
  bands: readonly string[],
): ScaleAccuracy {
  const conf = confusion(bands, pairs.map((p) => ({ actual: band(p.actual), predicted: band(p.pred) })));
  return {
    coverage: share(coverageN, total),
    n: pairs.length,
    medianAbsError: median(pairs.map((p) => Math.abs(p.pred - p.actual))),
    medianAbsLogRatio: median(pairs.map((p) => absLogRatio(p.pred, p.actual))),
    spearman: spearman(
      pairs.map((p) => p.pred),
      pairs.map((p) => p.actual),
    ),
    bandAgreement: conf.agreement,
    confusion: conf,
  };
}

function splitReport(cases: DatasetCase[], runs: Map<number, JudgeRun>): SplitReport {
  const judgedRuns = cases.map((c) => runs.get(c.issueNumber)).filter((r): r is JudgeRun => Boolean(r?.judged));
  const failures = cases.filter((c) => !runs.get(c.issueNumber)?.judged).length;
  const files = cases.map((c) => c.filesTouched);
  const lines = cases.map((c) => c.changedLines);
  const linesEx = cases.map((c) => c.changedLinesExcludingLockfilesSnapshots);
  const dirs = cases.map((c) => c.topLevelDirs.length);

  const filePairs: { pred: number; actual: number }[] = [];
  const linePairs: { pred: number; actual: number }[] = [];
  let filesEmitted = 0;
  let linesEmitted = 0;
  let bothAndPlan = 0;

  const needsPlanBySize: SplitReport["needsPlanBySize"] = {};
  const effortBySize: SplitReport["effortBySize"] = {};

  for (const c of cases) {
    const j = runs.get(c.issueNumber)?.judged?.judgment;
    const bin = sizeBin(c);
    needsPlanBySize[bin] ??= { n: 0, needsPlanTrue: 0, needsPlanFalse: 0, missing: 0 };
    effortBySize[bin] ??= Object.fromEntries([...EFFORTS, "missing"].map((e) => [e, 0]));
    needsPlanBySize[bin]!.n++;
    if (!j) {
      needsPlanBySize[bin]!.missing++;
      effortBySize[bin]!.missing! += 1;
    } else {
      if (j.needsPlan === true) needsPlanBySize[bin]!.needsPlanTrue++;
      else if (j.needsPlan === false) needsPlanBySize[bin]!.needsPlanFalse++;
      else needsPlanBySize[bin]!.missing++;
      const e = j.effort;
      effortBySize[bin]![e] = (effortBySize[bin]![e] ?? 0) + 1;
      if (j.filesTouched !== undefined) {
        filesEmitted++;
        filePairs.push({ pred: j.filesTouched, actual: c.filesTouched });
      }
      if (j.changedLines !== undefined) {
        linesEmitted++;
        linePairs.push({ pred: j.changedLines, actual: c.changedLines });
      }
    }
    if (c.filesTouched >= 15 && c.changedLines >= 1000 && j?.needsPlan === true) bothAndPlan++;
  }

  return {
    n: cases.length,
    judged: judgedRuns.length,
    failures,
    distribution: {
      files: percentileSummary(files),
      lines: percentileSummary(lines),
      linesExcludingLockfilesSnapshots: percentileSummary(linesEx),
      topLevelDirs: percentileSummary(dirs),
      percentileOf15Files: percentileWhere(files, 15),
      percentileOf1000Lines: percentileWhere(lines, 1000),
      percentileOf1000LinesExcluding: percentileWhere(linesEx, 1000),
      shareFilesGe15: share(cases.filter((c) => c.filesTouched >= 15).length, cases.length),
      shareLinesGe1000: share(cases.filter((c) => c.changedLines >= 1000).length, cases.length),
      shareBoth: share(cases.filter((c) => c.filesTouched >= 15 && c.changedLines >= 1000).length, cases.length),
      shareBothAndNeedsPlan: share(bothAndPlan, cases.length),
    },
    filesAccuracy: accuracy(filePairs, filesEmitted, cases.length, fileBand, FILE_BANDS),
    linesAccuracy: accuracy(linePairs, linesEmitted, cases.length, lineBand, LINE_BANDS),
    needsPlanBySize,
    effortBySize,
  };
}

function routesOpus(j: Judgment | undefined, rule: WhatIfRow["rule"], fileCutoff: number, lineCutoff: number): boolean {
  if (!j || j.filesTouched === undefined || j.changedLines === undefined) return false;
  const files = j.filesTouched >= fileCutoff;
  const lines = j.changedLines >= lineCutoff;
  if (rule === "filesAndLines") return files && lines;
  if (j.needsPlan !== true) return false;
  if (rule === "allThreeAnd") return files && lines;
  return files || lines;
}

function largestShare(cases: DatasetCase[], frac: number): Set<number> {
  const n = Math.max(1, Math.round(cases.length * frac));
  return new Set(
    cases
      .slice()
      .sort((a, b) => b.changedLines - a.changedLines || b.filesTouched - a.filesTouched)
      .slice(0, Math.min(n, cases.length))
      .map((c) => c.issueNumber),
  );
}

export function whatIf(train: DatasetCase[], runs: Map<number, JudgeRun>): WhatIfRow[] {
  const top5 = largestShare(train, 0.05);
  const top10 = largestShare(train, 0.1);
  const rules: WhatIfRow["rule"][] = ["allThreeAnd", "needsPlanAndFilesOrLines", "filesAndLines"];
  const rows: WhatIfRow[] = [];
  for (const rule of rules) {
    for (const fileCutoff of FILE_CUTOFFS) {
      for (const lineCutoff of LINE_CUTOFFS) {
        const hit = train.filter((c) => routesOpus(runs.get(c.issueNumber)?.judged?.judgment, rule, fileCutoff, lineCutoff));
        const catchOf = (set: Set<number>) => share(hit.filter((c) => set.has(c.issueNumber)).length, set.size);
        rows.push({
          rule,
          fileCutoff,
          lineCutoff,
          shareOpus: share(hit.length, train.length),
          catchLargest5: catchOf(top5),
          catchLargest10: catchOf(top10),
        });
      }
    }
  }
  return rows;
}

export function buildReport(datasetPath: string, data: DatasetFile, runs: JudgeRun[]): CalibrationReport {
  const byIssue = new Map(runs.map((r) => [r.issueNumber, r]));
  const { train, holdout } = holdoutSplit(data.cases);
  return {
    dataset: datasetPath,
    repo: data.repo,
    note: NOTE,
    holdoutShare: 0.2,
    train: splitReport(train, byIssue),
    holdout: splitReport(holdout, byIssue),
    whatIfTrainOnly: whatIf(train, byIssue),
    failures: runs.filter((r) => r.error).map((r) => ({ issueNumber: r.issueNumber, error: r.error! })),
  };
}

const pct = (x: number | null) => (x === null ? "n/a" : `${(100 * x).toFixed(1)}%`);
const num = (x: number | null) => (x === null ? "n/a" : Number.isInteger(x) ? String(x) : x.toFixed(3));

function distLine(label: string, s: ReturnType<typeof percentileSummary>): string {
  return `| ${label} | ${num(s.p50)} | ${num(s.p75)} | ${num(s.p90)} | ${num(s.p95)} | ${num(s.p99)} |`;
}

function confusionMd(title: string, c: ScaleAccuracy["confusion"]): string[] {
  const header = `| actual \\\\ predicted | ${c.bands.join(" | ")} |`;
  const sep = `| --- | ${c.bands.map(() => "---").join(" | ")} |`;
  const rows = c.bands.map((a) => `| ${a} | ${c.bands.map((p) => String(c.matrix[a]![p] ?? 0)).join(" | ")} |`);
  return [`#### ${title}`, "", header, sep, ...rows, ""];
}

function splitMd(name: string, s: SplitReport): string[] {
  return [
    `## ${name} (n=${s.n}, judged=${s.judged}, failures=${s.failures})`,
    "",
    "### Distribution of actual diffs",
    "",
    "| metric | p50 | p75 | p90 | p95 | p99 |",
    "| --- | --- | --- | --- | --- | --- |",
    distLine("filesTouched", s.distribution.files),
    distLine("changedLines", s.distribution.lines),
    distLine("changedLines excl. lockfiles/snapshots", s.distribution.linesExcludingLockfilesSnapshots),
    distLine("top-level dirs/packages", s.distribution.topLevelDirs),
    "",
    `15 files sits at percentile ${num(s.distribution.percentileOf15Files)} (share of cases with filesTouched <= 15).`,
    `1000 lines sits at percentile ${num(s.distribution.percentileOf1000Lines)} raw, ${num(s.distribution.percentileOf1000LinesExcluding)} excluding lockfiles/snapshots.`,
    `Share files>=15: ${pct(s.distribution.shareFilesGe15)}; lines>=1000: ${pct(s.distribution.shareLinesGe1000)}; both: ${pct(s.distribution.shareBoth)}; both and judge needsPlan: ${pct(s.distribution.shareBothAndNeedsPlan)}.`,
    "",
    "### Judge estimate accuracy vs actual",
    "",
    "| field | coverage | n | median abs error | median |log ratio| | Spearman | band agreement |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    `| filesTouched | ${pct(s.filesAccuracy.coverage)} | ${s.filesAccuracy.n} | ${num(s.filesAccuracy.medianAbsError)} | ${num(s.filesAccuracy.medianAbsLogRatio)} | ${num(s.filesAccuracy.spearman)} | ${pct(s.filesAccuracy.bandAgreement)} |`,
    `| changedLines | ${pct(s.linesAccuracy.coverage)} | ${s.linesAccuracy.n} | ${num(s.linesAccuracy.medianAbsError)} | ${num(s.linesAccuracy.medianAbsLogRatio)} | ${num(s.linesAccuracy.spearman)} | ${pct(s.linesAccuracy.bandAgreement)} |`,
    "",
    ...confusionMd("files bands (1 / 2-3 / 4-7 / 8+)", s.filesAccuracy.confusion),
    ...confusionMd("lines bands (<30 / 30-199 / 200-999 / 1000+)", s.linesAccuracy.confusion),
    "### needsPlan and effort vs actual size",
    "",
    "| size bin | n | needsPlan true | false | missing |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(s.needsPlanBySize).map(
      ([bin, r]) => `| ${bin} | ${r.n} | ${r.needsPlanTrue} | ${r.needsPlanFalse} | ${r.missing} |`,
    ),
    "",
    "| size bin | xs | s | m | l | xl | missing |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...Object.entries(s.effortBySize).map(
      ([bin, r]) => `| ${bin} | ${r.xs ?? 0} | ${r.s ?? 0} | ${r.m ?? 0} | ${r.l ?? 0} | ${r.xl ?? 0} | ${r.missing ?? 0} |`,
    ),
    "",
  ];
}

export function renderMarkdown(report: CalibrationReport): string {
  const whatIf = [
    "## What-if Opus rules (train split only)",
    "",
    report.note,
    "",
    "| rule | files | lines | share routed Opus | catch largest 5% | catch largest 10% |",
    "| --- | --- | --- | --- | --- | --- |",
    ...report.whatIfTrainOnly.map(
      (r) =>
        `| ${r.rule} | ${r.fileCutoff} | ${r.lineCutoff} | ${pct(r.shareOpus)} | ${pct(r.catchLargest5)} | ${pct(r.catchLargest10)} |`,
    ),
    "",
  ];
  return [
    `# Judge calibration: ${report.repo}`,
    "",
    `Dataset: ${report.dataset}`,
    `Failures: ${report.failures.length}`,
    "",
    ...splitMd("Train", report.train),
    ...splitMd("Holdout (newest 20% by closedAt; not used for thresholds)", report.holdout),
    ...whatIf,
  ].join("\n");
}

export function writeReportJson(path: string, report: CalibrationReport): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}
