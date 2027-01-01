import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDatasetFile, type DatasetCase, type DatasetFile } from "../eval/dataset.ts";
import { gateReport } from "../eval/gate.ts";
import { holdoutSplit } from "../eval/metrics.ts";
import {
  accuracyActuals,
  buildReport,
  cacheEntryKey,
  cachePathFor,
  judgeCases,
  loadCache,
  renderMarkdown,
  ticketKey,
  whatIf,
  type JudgeCache,
} from "../eval/report.ts";

const reply = (title: string, o: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "bug",
    effort: "s",
    risk: "low",
    confidence: "high",
    filesTouched: 2,
    changedLines: 40,
    needsPlan: false,
    gaps: [],
    evidence: [title],
    reasoning: "Small fix.",
    ...o,
  });

const mkCase = (n: number, closedAt: string, files: number, lines: number): DatasetCase => ({
  repo: "carbon-design-system/carbon",
  issueNumber: n,
  title: `Issue ${n} title`,
  body: `Issue ${n} title body text`,
  labels: [],
  createdAt: "2026-01-01T00:00:00Z",
  closedAt,
  prNumber: 100 + n,
  filesTouched: files,
  changedLines: lines,
  filesTouchedExcludingLockfilesSnapshots: files,
  changedLinesExcludingLockfilesSnapshots: lines,
  changedPaths: ["packages/react/src/a.ts"],
  topLevelDirs: ["packages/react"],
  mostlyTestsDocsSnapshots: false,
});

test("calibrate CLI refuses to run when llmScoring is off", () => {
  const r = spawnSync(process.execPath, ["eval/calibrate.ts", "eval/cases.synthetic.json"], {
    encoding: "utf8",
    env: { ...process.env, MODEL_ROUTER_OFF: "llmScoring" },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /llmScoring, which is switched off/);
});

test("judge cache skips a second model call for the same ticket text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "cache.json");
  const cache: JudgeCache = { repo: "carbon-design-system/carbon", entries: {} };
  const cases = [mkCase(1, "2026-01-01T00:00:00Z", 2, 40)];
  let calls = 0;
  const complete = async () => {
    calls++;
    return reply("Issue 1 title");
  };
  const first = await judgeCases(cases, complete, { cache, cachePath, concurrency: 1 });
  assert.equal(calls, 1);
  assert.equal(first[0]?.cached, false);
  const reloaded = loadCache(cachePath);
  const second = await judgeCases(cases, complete, { cache: reloaded, cachePath, concurrency: 1 });
  assert.equal(calls, 1);
  assert.equal(second[0]?.cached, true);
  assert.equal(second[0]?.judged?.judgment.filesTouched, 2);
});

test("a failed judge is counted and later cases still run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "cache.json");
  const cache: JudgeCache = { repo: "x/y", entries: {} };
  const cases = [mkCase(1, "2026-01-01T00:00:00Z", 1, 10), mkCase(2, "2026-01-02T00:00:00Z", 2, 20)];
  const complete = async (prompt: string) => {
    if (prompt.includes("Issue 1 title")) throw new Error("backend down");
    return reply("Issue 2 title");
  };
  const runs = await judgeCases(cases, complete, { cache, cachePath, concurrency: 2 });
  assert.equal(runs.filter((r) => r.error).length, 1);
  assert.equal(runs.filter((r) => r.judged).length, 1);
});

test("what-if uses train only and the current all-three AND rule", async () => {
  const cases = [
    mkCase(1, "2026-01-01T00:00:00Z", 2, 20),
    mkCase(2, "2026-01-02T00:00:00Z", 3, 40),
    mkCase(3, "2026-01-03T00:00:00Z", 4, 80),
    mkCase(4, "2026-01-04T00:00:00Z", 16, 1200),
    mkCase(5, "2026-01-05T00:00:00Z", 20, 2000),
  ];
  const { train, holdout } = holdoutSplit(cases);
  assert.deepEqual(holdout.map((c) => c.issueNumber), [5]);
  const runs = new Map(
    cases.map((c) => [
      cacheEntryKey(c.repo, c.issueNumber),
      {
        repo: c.repo,
        issueNumber: c.issueNumber,
        cached: false,
        judged: {
          judgment: {
            type: "bug" as const,
            effort: "m" as const,
            risk: "low" as const,
            confidence: "high" as const,
            gaps: [],
            filesTouched: c.filesTouched,
            changedLines: c.changedLines,
            needsPlan: c.filesTouched >= 15,
          },
          evidence: [c.title],
          reasoning: "x",
          confidenceLowered: false,
        },
      },
    ]),
  );
  const rows = whatIf(train, runs);
  const current = rows.find((r) => r.rule === "allThreeAnd" && r.fileCutoff === 15 && r.lineCutoff === 1000);
  assert.ok(current);
  // Train largest case is issue 4 (16 files, 1200 lines, needsPlan). Issue 5 is holdout and must not affect the table.
  assert.equal(current!.shareOpus, 1 / train.length);
  const data: DatasetFile = {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 5,
    linking: "",
    stratification: "",
    skipped: {},
    cases,
  };
  const report = buildReport("eval/data/x.dataset.json", data, [...runs.values()], { scoreHoldout: true });
  assert.equal(report.holdout!.n, 1);
  assert.equal(report.train.n, 4);
  assert.equal(report.repoStatsFrom, "none");
  assert.ok(report.whatIfTrainOnly.every((r) => r.shareOpus !== null));
  assert.match(report.note, /not whether Sonnet would pass/);
});

test("judge progress is logged and a timeout is counted as a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "cache.json");
  const cache: JudgeCache = { repo: "x/y", entries: {} };
  const cases = [mkCase(1, "2026-01-01T00:00:00Z", 1, 10)];
  const logs: string[] = [];
  const complete = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return reply("Issue 1 title");
  };
  const runs = await judgeCases(cases, complete, { cache, cachePath, concurrency: 1, timeoutMs: 5, log: (m) => logs.push(m) });
  assert.equal(runs[0]?.error?.includes("timed out"), true);
  assert.ok(logs.some((l) => /progress: judged 1\/1/.test(l)));
});

test("cachePathFor sits next to the dataset file", () => {
  assert.equal(cachePathFor("eval/data/carbon-design-system__carbon.dataset.json"), "eval/data/carbon-design-system__carbon.dataset.judge-cache.json");
});

const judgedRun = (c: DatasetCase, filesTouched: number, changedLines: number) => ({
  repo: c.repo,
  issueNumber: c.issueNumber,
  cached: false,
  judged: {
    judgment: {
      type: "bug" as const,
      effort: "s" as const,
      risk: "low" as const,
      confidence: "high" as const,
      gaps: [],
      filesTouched,
      changedLines,
      needsPlan: false,
    },
    evidence: [c.title],
    reasoning: "x",
    confidenceLowered: false,
  },
});

test("accuracy file counts drop generated paths, lockfiles, and snapshots", () => {
  const c: DatasetCase = {
    ...mkCase(1, "2026-01-01T00:00:00Z", 5, 200),
    filesTouchedExcludingLockfilesSnapshots: 3,
    changedLinesExcludingLockfilesSnapshots: 92,
    changedPaths: ["src/app.ts", "dist/app.min.js", "dist/app.js.map", "package-lock.json", "src/__snapshots__/app.snap"],
  };
  assert.deepEqual(accuracyActuals(c, false), { files: 1, lines: 92, lineSource: "excludingLockfilesSnapshots" });
  const data: DatasetFile = {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "",
    stratification: "",
    skipped: {},
    cases: [c, mkCase(2, "2026-01-02T00:00:00Z", 2, 40)],
  };
  const report = buildReport("eval/data/x.dataset.json", data, [judgedRun(c, 1, 40), judgedRun(data.cases[1]!, 2, 40)], { scoreHoldout: true });
  assert.equal(report.train.filesAccuracy.medianAbsError, 0);
  assert.equal(report.holdout!.n, 1);
  const md = renderMarkdown(report);
  assert.match(md, /excl\. lockfiles\/snapshots\/generated/);
  assert.match(md, /no tests/);
});

test("the no-tests accuracy view drops a *.test.ts from the file actual", () => {
  const c: DatasetCase = {
    ...mkCase(1, "2026-01-01T00:00:00Z", 2, 27),
    changedPaths: ["src/fix.ts", "src/fix.test.ts"],
  };
  assert.deepEqual(accuracyActuals(c, false), { files: 2, lines: 27, lineSource: "excludingLockfilesSnapshots" });
  assert.deepEqual(accuracyActuals(c, true), { files: 1, lines: 27, lineSource: "excludingLockfilesSnapshots" });
  const older = mkCase(2, "2026-01-02T00:00:00Z", 2, 40);
  const data: DatasetFile = {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 2,
    linking: "",
    stratification: "",
    skipped: {},
    cases: [c, older],
  };
  const report = buildReport("eval/data/x.dataset.json", data, [judgedRun(c, 1, 27), judgedRun(older, 2, 40)], { scoreHoldout: true });
  assert.equal(report.train.filesAccuracy.medianAbsError, 1);
  assert.equal(report.train.filesAccuracyNoTests.medianAbsError, 0);
});

test("an older fixture without excluding fields still scores", () => {
  const raw = {
    repo: "stub/local",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 2,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [
      {
        issueNumber: 1,
        title: "Issue 1 title",
        body: "Issue 1 title body text",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        closedAt: "2026-01-02T00:00:00Z",
        prNumber: 101,
        filesTouched: 2,
        changedLines: 40,
        changedPaths: ["src/a.ts"],
        topLevelDirs: ["src"],
        mostlyTestsDocsSnapshots: false,
      },
      {
        issueNumber: 2,
        title: "Issue 2 title",
        body: "Issue 2 title body text",
        labels: [],
        createdAt: "2026-01-01T00:00:00Z",
        closedAt: "2026-01-03T00:00:00Z",
        prNumber: 102,
        filesTouched: 3,
        changedLines: 80,
        changedPaths: ["src/b.ts", "src/c.ts", "src/d.ts"],
        topLevelDirs: ["src"],
        mostlyTestsDocsSnapshots: false,
      },
    ],
  };
  const data = parseDatasetFile(raw);
  const report = buildReport("mini.dataset.json", data, [judgedRun(data.cases[0]!, 2, 40), judgedRun(data.cases[1]!, 3, 80)], { scoreHoldout: true });
  assert.equal(report.train.n, 1);
  assert.equal(report.holdout!.n, 1);
  assert.equal(report.train.filesAccuracy.n, 1);
  assert.equal(report.train.linesAccuracy.n, 1);
  assert.equal(report.train.filesAccuracyNoTests.n, 1);
  assert.equal(report.holdout!.filesAccuracy.medianAbsError, 0);
  assert.match(renderMarkdown(report), /excl\. lockfiles\/snapshots\/generated/);
  assert.match(renderMarkdown(report), /changedLines raw/);
  assert.match(renderMarkdown(report), /Line actual sources: per-file 0; stored excl\. lockfiles\/snapshots 0; raw 1/);
});

test("per-file lines drop dist, map, and test lines when the listing is complete", () => {
  const c: DatasetCase = {
    ...mkCase(1, "2026-01-01T00:00:00Z", 4, 162),
    filesTouchedExcludingLockfilesSnapshots: 4,
    changedLinesExcludingLockfilesSnapshots: 162,
    changedPaths: ["src/fix.ts", "src/fix.test.ts", "dist/app.min.js", "dist/app.js.map"],
    changedFiles: [
      { path: "src/fix.ts", additions: 10, deletions: 2 },
      { path: "src/fix.test.ts", additions: 40, deletions: 0 },
      { path: "dist/app.min.js", additions: 100, deletions: 0 },
      { path: "dist/app.js.map", additions: 10, deletions: 0 },
    ],
    filesComplete: true,
  };
  assert.deepEqual(accuracyActuals(c, false), { files: 2, lines: 52, lineSource: "perFile" });
  assert.deepEqual(accuracyActuals(c, true), { files: 1, lines: 12, lineSource: "perFile" });
  const hold = mkCase(2, "2026-01-02T00:00:00Z", 2, 40);
  const data: DatasetFile = {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 2,
    linking: "",
    stratification: "",
    skipped: {},
    cases: [c, hold],
  };
  const report = buildReport("eval/data/x.dataset.json", data, [judgedRun(c, 1, 12), judgedRun(hold, 2, 40)], { scoreHoldout: true });
  assert.equal(report.train.linesAccuracy.medianAbsError, 40);
  assert.equal(report.train.linesAccuracyNoTests.medianAbsError, 0);
  assert.deepEqual(report.train.lineActualSources, { perFile: 1, excludingLockfilesSnapshots: 0, raw: 0 });
  const md = renderMarkdown(report);
  assert.match(md, /changedLines excl\. lockfiles\/snapshots\/generated \|/);
  assert.match(md, /changedLines excl\. lockfiles\/snapshots\/generated\/tests \|/);
  assert.match(md, /Line actual sources: per-file 1; stored excl\. lockfiles\/snapshots 0; raw 0/);
});

test("an incomplete file list falls back and the line row says so", () => {
  const c: DatasetCase = {
    ...mkCase(1, "2026-01-01T00:00:00Z", 3, 150),
    filesTouchedExcludingLockfilesSnapshots: 3,
    changedLinesExcludingLockfilesSnapshots: 150,
    changedPaths: ["src/fix.ts"],
    changedFiles: [{ path: "src/fix.ts", additions: 10, deletions: 0 }],
    filesComplete: false,
  };
  assert.deepEqual(accuracyActuals(c, false), { files: 3, lines: 150, lineSource: "excludingLockfilesSnapshots" });
  const hold = mkCase(2, "2026-01-02T00:00:00Z", 2, 40);
  const data: DatasetFile = {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 2,
    linking: "",
    stratification: "",
    skipped: {},
    cases: [c, hold],
  };
  const report = buildReport("eval/data/x.dataset.json", data, [judgedRun(c, 1, 40), judgedRun(hold, 2, 40)], { scoreHoldout: true });
  assert.deepEqual(report.train.lineActualSources, { perFile: 0, excludingLockfilesSnapshots: 1, raw: 0 });
  const md = renderMarkdown(report);
  assert.match(md, /changedLines excl\. lockfiles\/snapshots \|/);
  assert.doesNotMatch(md, /changedLines excl\. lockfiles\/snapshots\/generated \|/);
  assert.match(md, /Line actual sources: per-file 0; stored excl\. lockfiles\/snapshots 1; raw 0/);
});

test("cached judge JSON is readable after a run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "c.json");
  writeFileSync(cachePath, JSON.stringify({ repo: "a/b", entries: {} }));
  assert.deepEqual(loadCache(cachePath).entries, {});
  assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).repo, "a/b");
});

const judgedPayload = {
  judgment: {
    type: "bug" as const,
    effort: "s" as const,
    risk: "low" as const,
    confidence: "high" as const,
    gaps: [],
    filesTouched: 2,
    changedLines: 40,
    needsPlan: false,
  },
  evidence: ["Issue 1 title"],
  reasoning: "Small fix.",
  confidenceLowered: false,
};

test("two repos that both have issue #1 store two cache entries and a second run makes no new calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "cache.json");
  const cache: JudgeCache = { entries: {} };
  const cases = [
    { ...mkCase(1, "2026-01-01T00:00:00Z", 2, 40), repo: "a/a" },
    { ...mkCase(1, "2026-01-02T00:00:00Z", 2, 40), repo: "b/b", title: "Issue 1 from b", body: "Issue 1 from b body" },
  ];
  let calls = 0;
  const complete = async () => {
    calls++;
    return reply("stub");
  };
  const first = await judgeCases(cases, complete, { cache, cachePath, concurrency: 1 });
  assert.equal(calls, 2);
  assert.equal(first.every((r) => r.cached === false), true);
  const saved = JSON.parse(readFileSync(cachePath, "utf8")) as JudgeCache;
  assert.deepEqual(Object.keys(saved.entries).sort(), ["a/a#1", "b/b#1"]);
  const reloaded = loadCache(cachePath);
  const second = await judgeCases(cases, complete, { cache: reloaded, cachePath, concurrency: 1 });
  assert.equal(calls, 2);
  assert.equal(second.every((r) => r.cached === true), true);
});

test("a legacy single-repo cache keyed by issue number hits its repo and misses another repo with the same issue number", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "legacy.judge-cache.json");
  const carbon = mkCase(1, "2026-01-01T00:00:00Z", 2, 40);
  const legacy = {
    repo: "carbon-design-system/carbon",
    entries: {
      "1": { ticketKey: ticketKey(carbon), judged: judgedPayload },
    },
  };
  writeFileSync(cachePath, `${JSON.stringify(legacy, null, 2)}\n`);
  const before = readFileSync(cachePath);
  const loaded = loadCache(cachePath);
  assert.deepEqual(readFileSync(cachePath), before);
  assert.ok(loaded.entries["carbon-design-system/carbon#1"]);
  assert.equal(loaded.entries["1"], undefined);

  let calls = 0;
  const complete = async () => {
    calls++;
    return reply("Issue 1 title");
  };
  const carbonHit = await judgeCases([carbon], complete, { cache: loaded, cachePath, concurrency: 1 });
  assert.equal(calls, 0);
  assert.equal(carbonHit[0]?.cached, true);
  assert.deepEqual(readFileSync(cachePath), before);

  const other = { ...carbon, repo: "pydantic/pydantic" };
  const otherMiss = await judgeCases([other], complete, { cache: loadCache(cachePath), cachePath, concurrency: 1 });
  assert.equal(calls, 1);
  assert.equal(otherMiss[0]?.cached, false);
});

test("a changed ticket text misses the judge cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-cal-"));
  const cachePath = join(dir, "cache.json");
  const cache: JudgeCache = { entries: {} };
  const original = mkCase(1, "2026-01-01T00:00:00Z", 2, 40);
  let calls = 0;
  const complete = async () => {
    calls++;
    return reply("Issue 1 title");
  };
  await judgeCases([original], complete, { cache, cachePath, concurrency: 1 });
  assert.equal(calls, 1);
  const changed = { ...original, body: `${original.body} changed` };
  const second = await judgeCases([changed], complete, { cache: loadCache(cachePath), cachePath, concurrency: 1 });
  assert.equal(calls, 2);
  assert.equal(second[0]?.cached, false);
});

test("a multi-repo report title lists every repo", () => {
  const cases = [
    { ...mkCase(1, "2026-01-01T00:00:00Z", 2, 40), repo: "mui/material-ui" },
    { ...mkCase(2, "2026-01-02T00:00:00Z", 3, 80), repo: "pydantic/pydantic" },
  ];
  const data = parseDatasetFile({
    repos: ["mui/material-ui", "pydantic/pydantic"],
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "",
    stratification: "",
    skipped: {},
    cases,
  });
  assert.equal("repo" in data && data.repo !== undefined, false);
  const report = buildReport("eval/data/multi.dataset.json", data, cases.map((c) => judgedRun(c, 2, 40)));
  assert.deepEqual(report.repos, ["mui/material-ui", "pydantic/pydantic"]);
  const md = renderMarkdown(report);
  assert.match(md, /^# Judge calibration: mui\/material-ui, pydantic\/pydantic$/m);
});

test("the default report scores train only and leaves the holdout out of markdown and JSON", () => {
  const cases = [1, 2, 3, 4, 5].map((n) => mkCase(n, `2026-11-0${n}T00:00:00Z`, 2, 40));
  const data = { repo: "x/y", builtAt: "", limit: 5, linking: "", stratification: "", skipped: {}, cases };
  const report = buildReport("eval/data/x.dataset.json", data, cases.map((c) => judgedRun(c, 2, 40)));
  assert.equal(report.holdout, undefined);
  assert.equal(report.holdoutN, 1);
  const md = renderMarkdown(report);
  assert.match(md, /^## Train CV \(n=4/m);
  assert.doesNotMatch(md, /^## Holdout/m);
});

test("within-repo Spearman ignores the size gap between repos", () => {
  const cases = [
    { ...mkCase(1, "2026-11-01T00:00:00Z", 1, 10), repo: "o/small" },
    { ...mkCase(2, "2026-11-02T00:00:00Z", 2, 20), repo: "o/small" },
    { ...mkCase(3, "2026-11-03T00:00:00Z", 10, 1000), repo: "o/big" },
    { ...mkCase(4, "2026-11-04T00:00:00Z", 20, 2000), repo: "o/big" },
    { ...mkCase(5, "2026-11-05T00:00:00Z", 1, 1), repo: "o/big" },
  ];
  const data = { repos: ["o/big", "o/small"], builtAt: "", limit: 5, linking: "", stratification: "", skipped: {}, cases };
  // Predictions order each repo correctly but put the small repo above the big one.
  const guesses = [500, 600, 5, 6, 0];
  const report = buildReport("eval/data/x.dataset.json", data, cases.map((c, i) => judgedRun(c, 1, guesses[i]!)));
  assert.equal(report.train.linesAccuracy.spearmanWithinRepo, 1);
  assert.ok(report.train.linesAccuracy.spearman! < 0);
});

test("train rows are grouped by language, framework tag and author kind", () => {
  const of = (n: number, repo: string, language: string, botAuthored: boolean) => ({
    ...mkCase(n, `2026-11-0${n}T00:00:00Z`, 2, 40),
    repo,
    language,
    botAuthored,
  });
  const cases = [
    of(1, "mui/material-ui", "JavaScript", false),
    of(2, "o/py", "Python", true),
    of(3, "o/py", "Python", false),
    of(4, "o/py", "Python", false),
    of(5, "o/py", "Python", false),
  ];
  const data = { repos: ["mui/material-ui", "o/py"], builtAt: "", limit: 5, linking: "", stratification: "", skipped: {}, cases };
  const report = buildReport("eval/data/x.dataset.json", data, cases.map((c) => judgedRun(c, 2, 40)));
  assert.deepEqual(
    report.languageGroups.map((g) => [g.label, g.n]),
    [["JavaScript", 1], ["all but JavaScript", 3], ["Python", 3], ["all but Python", 1], ["React (framework)", 1], ["all but React (framework)", 3]],
  );
  assert.deepEqual(report.authorGroups.map((g) => [g.label, g.n]), [["botAuthored", 1], ["human", 3]]);
  assert.match(renderMarkdown(report), /### Leave one language out/);
});

test("a perfect judge beats the repo median baseline and catches the largest case", () => {
  const cases = ["o/a", "o/b"].flatMap((repo, r) =>
    [1, 2, 3, 4, 5].map((n) => ({ ...mkCase(r * 10 + n, `2026-11-${10 + r * 5 + n}T00:00:00Z`, n * 4, n * 300), repo, changedPaths: [] })),
  );
  const data = { repos: ["o/a", "o/b"], builtAt: "", limit: 5, linking: "", stratification: "", skipped: {}, cases };
  const runs = cases.map((c) => judgedRun(c, c.filesTouched, c.changedLines));
  for (const run of runs) run.judged!.judgment.needsPlan = true;
  const report = buildReport("eval/data/x.dataset.json", data, runs, { scoreHoldout: true, rejudged: runs.slice(0, 2) });
  assert.equal(report.gate.judge.linesLogRatio.value, 0);
  assert.ok(report.gate.baseline.linesLogRatio! > 0);
  assert.equal(report.gate.opus.before.recall, 1);
  assert.equal(report.gate.multiplier.lines, 1);
  assert.equal(report.noise!.lines, 0);
  assert.equal(report.holdoutGate!.judge.linesLogRatio, 0);
  const md = renderMarkdown(report);
  for (const row of ["A: repo median", "B: judge", "judge x multiplier (held-out repos)", "Should be Opus", "beats judge noise on held-out repos: no"]) assert.ok(md.includes(row), row);
});

test("the multiplier learned on other repos removes a shared underestimate", () => {
  const rows = ["a", "b", "c"].flatMap((repo) =>
    [100, 200, 300].map((lines) => ({ repo, actual: { files: 2, lines }, pred: { files: 2, lines: lines / 5, needsPlan: true } })),
  );
  const gate = gateReport(rows, { files: 10, lines: 700 }, [{ files: 10, lines: 700 }], 50);
  assert.ok(gate.linesGain!.low! > 1);
  assert.ok(Math.abs(gate.multiplier.lines! - 5) < 0.2);
});
