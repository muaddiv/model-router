// Markdown rendering for the calibration report.
import { OPUS_SIGNALS_NEEDED } from "../src/router.ts";
import type { OpusScore, Range, SizeScores } from "./gate.ts";
import type { Percentiles } from "./metrics.ts";
import type { CalibrationReport, LineActualSources, ScaleAccuracy, SplitReport } from "./report.ts";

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
  return `| ${name} | ${pct(a.coverage)} | ${a.n} | ${num(a.medianAbsError)} | ${num(a.medianAbsLogRatio)} | ${num(a.spearman)} | ${num(a.spearmanWithinRepo)} | ${pct(a.bandAgreement)} |`;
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

function sizeByRepoMd(s: SplitReport): string[] {
  return [
    "### Actual size by repo (excl. lockfiles/snapshots/generated)",
    "",
    "| repo | n | files p50 | files p90 | lines p50 | lines p90 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...Object.entries(s.sizeByRepo).map(
      ([repo, r]) => `| ${repo} | ${r.n} | ${num(r.files.p50)} | ${num(r.files.p90)} | ${num(r.lines.p50)} | ${num(r.lines.p90)} |`,
    ),
    "",
  ];
}

function accuracyTable(files: ScaleAccuracy, lines: ScaleAccuracy, fileLabel: string, lineLabel: string): string[] {
  return [
    "| field | coverage | n | median abs error | median |log ratio| | Spearman | Spearman within repo | band agreement |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    accuracyRow(fileLabel, files),
    accuracyRow(lineLabel, lines),
    "",
  ];
}

function sourceKinds(sources: LineActualSources): number {
  return [sources.perFile, sources.excludingLockfilesSnapshots, sources.raw].filter((n) => n > 0).length;
}

function lineLabel(excludeTests: boolean, sources: LineActualSources): string {
  if (sourceKinds(sources) > 1) return "changedLines mixed sources";
  if (sources.perFile > 0) {
    return excludeTests
      ? "changedLines excl. lockfiles/snapshots/generated/tests"
      : "changedLines excl. lockfiles/snapshots/generated";
  }
  if (sources.excludingLockfilesSnapshots > 0) return "changedLines excl. lockfiles/snapshots";
  return "changedLines raw";
}

function lineSourceNote(sources: LineActualSources): string {
  return `Line actual sources: per-file ${sources.perFile}; stored excl. lockfiles/snapshots ${sources.excludingLockfilesSnapshots}; raw ${sources.raw}.`;
}

function accuracySection(s: SplitReport): string[] {
  const mainLines = lineLabel(false, s.lineActualSources);
  const noTestLines = lineLabel(true, s.lineActualSources);
  return [
    "### Judge estimate accuracy vs actual (excl. lockfiles/snapshots/generated)",
    "",
    "Errors, correlations and band agreement weight each case by 1 / (cases from its repo), so every repo counts the same. Coverage, n and the confusion tables are plain counts.",
    "",
    "File actuals drop lockfiles, snapshots, `*.min.js`, `*.map`, and `dist/` from stored paths. Line actuals use per-file rows when those rows are present and complete; otherwise they fall back to the stored excluding-lockfiles/snapshots totals, then raw. Tests stay in this main view. The judge prompt asks for files and lines the change will edit and does not carve tests out. Distribution above uses raw counts.",
    "",
    lineSourceNote(s.lineActualSources),
    "",
    ...accuracyTable(
      s.filesAccuracy,
      s.linesAccuracy,
      "filesTouched excl. lockfiles/snapshots/generated",
      mainLines,
    ),
    ...confusionMd("files bands (1 / 2-3 / 4-7 / 8+), excl. lockfiles/snapshots/generated", s.filesAccuracy.confusion),
    ...confusionMd(`lines bands (<30 / 30-199 / 200-999 / 1000+), ${mainLines.replace("changedLines ", "")}`, s.linesAccuracy.confusion),
    "### Judge estimate accuracy vs actual, no tests (excl. lockfiles/snapshots/generated/tests)",
    "",
    "File actuals also drop paths matched by the test classifier. Line actuals drop those test files only when per-file rows are present and complete.",
    "",
    lineSourceNote(s.lineActualSources),
    "",
    ...accuracyTable(
      s.filesAccuracyNoTests,
      s.linesAccuracyNoTests,
      "filesTouched excl. lockfiles/snapshots/generated/tests",
      noTestLines,
    ),
    ...confusionMd("files bands (1 / 2-3 / 4-7 / 8+), excl. lockfiles/snapshots/generated/tests", s.filesAccuracyNoTests.confusion),
    ...confusionMd(`lines bands (<30 / 30-199 / 200-999 / 1000+), ${noTestLines.replace("changedLines ", "")}`, s.linesAccuracyNoTests.confusion),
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
  return [`## ${name} (n=${s.n}, judged=${s.judged}, failures=${s.failures})`, "", ...distSection(s), ...sizeByRepoMd(s), ...accuracySection(s), ...crossTabs(s)];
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

type GroupRow = CalibrationReport["folds"][number] & { label: string };

function groupTable(first: string, rows: GroupRow[]): string[] {
  return [
    `| ${first} | repos | n | judged | files Spearman | files median abs log ratio | lines Spearman | lines median abs log ratio | lines Spearman, no tests | lines median abs log ratio, no tests |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (f) =>
        `| ${f.label} | ${f.repos.join(", ")} | ${f.n} | ${f.judged} | ${num(f.filesAccuracy.spearman)} | ${num(f.filesAccuracy.medianAbsLogRatio)} | ${num(f.linesAccuracy.spearman)} | ${num(f.linesAccuracy.medianAbsLogRatio)} | ${num(f.linesAccuracyNoTests.spearman)} | ${num(f.linesAccuracyNoTests.medianAbsLogRatio)} |`,
    ),
    "",
  ];
}

function foldsMd(folds: CalibrationReport["folds"]): string[] {
  const note = folds.length < 2 ? ["The train split has one repo, so no repo can be held out against another.", ""] : [];
  return [
    "### Grouped CV folds (whole repos held out)",
    "",
    ...note,
    ...groupTable("fold", folds.map((f, i) => ({ label: String(i + 1), ...f }))),
  ];
}

function languagesMd(groups: GroupRow[]): string[] {
  const body = groups.length ? groupTable("group", groups) : ["No case records a language. Rebuild the dataset to get these rows.", ""];
  return ["### Leave one language out", "", ...body];
}

function authorsMd(groups: GroupRow[]): string[] {
  return ["### Bot and human authored PRs", "", ...groupTable("author", groups)];
}

const ranged = (r: Range | undefined) => (r ? `${num(r.value)} [${num(r.low)}, ${num(r.high)}]` : "n/a");

const SIZE_HEADER = [
  "| method | lines median abs log ratio | lines Spearman | files median abs log ratio | files Spearman |",
  "| --- | --- | --- | --- | --- |",
];

const SIZE_KEYS: (keyof SizeScores)[] = ["linesLogRatio", "linesSpearman", "filesLogRatio", "filesSpearman"];

const plainRows = (methods: Record<string, SizeScores>) =>
  Object.entries(methods).map(([name, s]) => `| ${name} | ${SIZE_KEYS.map((k) => num(s[k])).join(" | ")} |`);

const rangedRows = (methods: Record<string, Record<keyof SizeScores, Range> | undefined>) =>
  Object.entries(methods).map(([name, s]) => `| ${name} | ${SIZE_KEYS.map((k) => ranged(s?.[k])).join(" | ")} |`);

const opusRows = (estimates: Record<string, OpusScore | undefined>) =>
  Object.entries(estimates).map(([name, s]) =>
    s ? `| ${name} | ${s.shouldBe} | ${s.routed} | ${pct(s.recall)} | ${pct(s.precision)} |` : `| ${name} | n/a | n/a | n/a | n/a |`,
  );

const OPUS_HEADER = ["| estimate | should be Opus | routed Opus | recall | precision |", "| --- | --- | --- | --- | --- |"];

function beatsNoise(report: CalibrationReport): string {
  const gain = report.gate.linesGain?.low;
  const floor = report.noise?.lines;
  if (gain === null || gain === undefined) return "Multiplier beats judge noise on held-out repos: n/a (needs at least two repos).";
  if (floor === null || floor === undefined) return "Multiplier beats judge noise on held-out repos: not measured (pass --noise 20).";
  return `Multiplier beats judge noise on held-out repos: ${gain > floor ? "yes" : "no"} (low end of the lines gain ${num(gain)}, noise floor ${num(floor)}).`;
}

function noiseMd(report: CalibrationReport): string {
  const n = report.noise;
  if (!n) return "Judge noise: not measured.";
  return `Judge noise over ${n.n} re-judged cases: median abs log ratio between runs ${num(n.lines)} lines, ${num(n.files)} files; Opus rule flipped on ${n.opusFlips}.`;
}

function gateMd(report: CalibrationReport): string[] {
  const g = report.gate;
  const t = g.opus.tuned;
  return [
    "## Bias gate (train split)",
    "",
    "Ranges are 95% bootstrap over whole repos, so with few repos they are coarse. Baseline A is each repo's median actual lines, taken from the same train rows.",
    "",
    ...SIZE_HEADER,
    ...plainRows({ "A: repo median": g.baseline }),
    ...rangedRows({ "B: judge": g.judge, "judge x multiplier (held-out repos)": g.scaled }),
    "",
    `Gain from the multiplier (judge minus scaled abs log ratio): lines ${ranged(g.linesGain)}, files ${ranged(g.filesGain)}.`,
    noiseMd(report),
    beatsNoise(report),
    "",
    "| fitted multiplier | lines | files |",
    "| --- | --- | --- |",
    `| all train repos | ${num(g.multiplier.lines)} | ${num(g.multiplier.files)} |`,
    ...Object.entries(g.repoMultipliers).map(([repo, m]) => `| ${repo} | ${num(m.lines)} | ${num(m.files)} |`),
    "",
    `### Should be Opus (largest 10% of each repo), rule ${OPUS_SIGNALS_NEEDED} of 6 signals (files >= ${g.opus.cutoffs.files}, lines >= ${g.opus.cutoffs.lines})`,
    "",
    ...OPUS_HEADER,
    ...opusRows({ judge: g.opus.before, "judge x multiplier (held-out repos)": g.opus.after, "judge, cutoffs tuned on other repos": t.heldOut }),
    "",
    `Cutoffs with the best F1 on all train rows: files >= ${ranged(t.filesRange)}, lines >= ${ranged(t.linesRange)}. Reported only; no config is changed.`,
    "",
  ];
}

function holdoutGateMd(report: CalibrationReport): string[] {
  const h = report.holdoutGate;
  if (!h) return [];
  return [
    "### Holdout baselines and multiplier (median and multiplier learned on train)",
    "",
    ...SIZE_HEADER,
    ...plainRows({
      "A: repo median": h.baseline,
      "B: judge": h.judge,
      [`judge x multiplier (lines ${num(h.multiplier.lines)}, files ${num(h.multiplier.files)})`]: h.scaled,
    }),
    "",
    ...OPUS_HEADER,
    ...opusRows({ judge: h.opus.before, "judge x multiplier": h.opus.after }),
    "",
  ];
}

function holdoutMd(report: CalibrationReport): string[] {
  if (report.holdout) return splitMd("Holdout (newest 20% by closedAt; not used for thresholds)", report.holdout);
  return [`${report.holdoutN} newest cases are held out and not scored. Pass --score-holdout to score them.`, ""];
}

export function renderMarkdown(report: CalibrationReport): string {
  return [
    `# Judge calibration: ${report.repos.join(", ")}`,
    "",
    `Dataset: ${report.dataset}`,
    `Repo stats: ${report.repoStatsFrom}`,
    `Failures: ${report.failures.length}`,
    "",
    ...splitMd("Train CV", report.train),
    ...foldsMd(report.folds),
    ...languagesMd(report.languageGroups),
    ...authorsMd(report.authorGroups),
    ...gateMd(report),
    ...holdoutMd(report),
    ...holdoutGateMd(report),
    ...whatIfMd(report),
  ].join("\n");
}
