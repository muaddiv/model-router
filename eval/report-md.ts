// Markdown rendering for the calibration report.
import type { Percentiles } from "./metrics.ts";
import type { CalibrationReport, ScaleAccuracy, SplitReport } from "./report.ts";

const pct = (x: number | null) => (x === null ? "n/a" : `${(100 * x).toFixed(1)}%`);
const num = (x: number | null) => (x === null ? "n/a" : Number.isInteger(x) ? String(x) : x.toFixed(3));

function distLine(label: string, s: Percentiles): string {
  return `| ${label} | ${num(s.p50)} | ${num(s.p75)} | ${num(s.p90)} | ${num(s.p95)} | ${num(s.p99)} |`;
}

function confusionMd(title: string, c: ScaleAccuracy["confusion"]): string[] {
  const header = `| actual \\\\ predicted | ${c.bands.join(" | ")} |`;
  const sep = `| --- | ${c.bands.map(() => "---").join(" | ")} |`;
  const rows = c.bands.map((a) => `| ${a} | ${c.bands.map((p) => String(c.matrix[a]![p] ?? 0)).join(" | ")} |`);
  return [`#### ${title}`, "", header, sep, ...rows, ""];
}

function accuracyRow(name: string, a: ScaleAccuracy): string {
  return `| ${name} | ${pct(a.coverage)} | ${a.n} | ${num(a.medianAbsError)} | ${num(a.medianAbsLogRatio)} | ${num(a.spearman)} | ${pct(a.bandAgreement)} |`;
}

function distSection(s: SplitReport): string[] {
  const d = s.distribution;
  return [
    "### Distribution of actual diffs",
    "",
    "| metric | p50 | p75 | p90 | p95 | p99 |",
    "| --- | --- | --- | --- | --- | --- |",
    distLine("filesTouched", d.files),
    distLine("changedLines", d.lines),
    distLine("changedLines excl. lockfiles/snapshots", d.linesExcludingLockfilesSnapshots),
    distLine("top-level dirs/packages", d.topLevelDirs),
    "",
    `15 files sits at percentile ${num(d.percentileOf15Files)} (share of cases with filesTouched <= 15).`,
    `1000 lines sits at percentile ${num(d.percentileOf1000Lines)} raw, ${num(d.percentileOf1000LinesExcluding)} excluding lockfiles/snapshots.`,
    `Share files>=15: ${pct(d.shareFilesGe15)}; lines>=1000: ${pct(d.shareLinesGe1000)}; both: ${pct(d.shareBoth)}; both and judge needsPlan: ${pct(d.shareBothAndNeedsPlan)}.`,
    "",
  ];
}

function accuracyTable(files: ScaleAccuracy, lines: ScaleAccuracy, fileLabel: string, lineLabel: string): string[] {
  return [
    "| field | coverage | n | median abs error | median |log ratio| | Spearman | band agreement |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    accuracyRow(fileLabel, files),
    accuracyRow(lineLabel, lines),
    "",
  ];
}

function accuracySection(s: SplitReport): string[] {
  return [
    "### Judge estimate accuracy vs actual (excl. lockfiles/snapshots/generated)",
    "",
    "File actuals drop lockfiles, snapshots, `*.min.js`, `*.map`, and `dist/` from stored paths. Line actuals use the stored excluding-lockfiles/snapshots totals: cases do not record per-file line counts, so generated-file lines stay in the line actual. Tests stay in this main view. The judge prompt asks for files and lines the change will edit and does not carve tests out. Distribution above uses raw counts.",
    "",
    ...accuracyTable(
      s.filesAccuracy,
      s.linesAccuracy,
      "filesTouched excl. lockfiles/snapshots/generated",
      "changedLines excl. lockfiles/snapshots",
    ),
    ...confusionMd("files bands (1 / 2-3 / 4-7 / 8+), excl. lockfiles/snapshots/generated", s.filesAccuracy.confusion),
    ...confusionMd("lines bands (<30 / 30-199 / 200-999 / 1000+), excl. lockfiles/snapshots", s.linesAccuracy.confusion),
    "### Judge estimate accuracy vs actual, no tests (excl. lockfiles/snapshots/generated/tests)",
    "",
    "Same line actuals as the main view. File actuals also drop paths matched by the test classifier.",
    "",
    ...accuracyTable(
      s.filesAccuracyNoTests,
      s.linesAccuracyNoTests,
      "filesTouched excl. lockfiles/snapshots/generated/tests",
      "changedLines excl. lockfiles/snapshots",
    ),
    ...confusionMd("files bands (1 / 2-3 / 4-7 / 8+), excl. lockfiles/snapshots/generated/tests", s.filesAccuracyNoTests.confusion),
    ...confusionMd("lines bands (<30 / 30-199 / 200-999 / 1000+), excl. lockfiles/snapshots", s.linesAccuracyNoTests.confusion),
  ];
}

function crossTabs(s: SplitReport): string[] {
  return [
    "### needsPlan and effort vs actual size",
    "",
    "| size bin | n | needsPlan true | false | missing |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(s.needsPlanBySize).map(([bin, r]) => `| ${bin} | ${r.n} | ${r.needsPlanTrue} | ${r.needsPlanFalse} | ${r.missing} |`),
    "",
    "| size bin | xs | s | m | l | xl | missing |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...Object.entries(s.effortBySize).map(([bin, r]) => `| ${bin} | ${r.xs ?? 0} | ${r.s ?? 0} | ${r.m ?? 0} | ${r.l ?? 0} | ${r.xl ?? 0} | ${r.missing ?? 0} |`),
    "",
  ];
}

function splitMd(name: string, s: SplitReport): string[] {
  return [`## ${name} (n=${s.n}, judged=${s.judged}, failures=${s.failures})`, "", ...distSection(s), ...accuracySection(s), ...crossTabs(s)];
}

function whatIfMd(report: CalibrationReport): string[] {
  return [
    "## What-if Opus rules (train split only)",
    "",
    report.note,
    "",
    "| rule | files | lines | share routed Opus | catch largest 5% | catch largest 10% |",
    "| --- | --- | --- | --- | --- | --- |",
    ...report.whatIfTrainOnly.map(
      (r) => `| ${r.rule} | ${r.fileCutoff} | ${r.lineCutoff} | ${pct(r.shareOpus)} | ${pct(r.catchLargest5)} | ${pct(r.catchLargest10)} |`,
    ),
    "",
  ];
}

export function renderMarkdown(report: CalibrationReport): string {
  return [
    `# Judge calibration: ${report.repo}`,
    "",
    `Dataset: ${report.dataset}`,
    `Repo stats: ${report.repoStatsFrom}`,
    `Failures: ${report.failures.length}`,
    "",
    ...splitMd("Train", report.train),
    ...splitMd("Holdout (newest 20% by closedAt; not used for thresholds)", report.holdout),
    ...whatIfMd(report),
  ].join("\n");
}
