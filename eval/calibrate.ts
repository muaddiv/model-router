#!/usr/bin/env node
// Usage: MODEL_ROUTER_FLAGS=llmScoring node --env-file=.env eval/calibrate.ts [dataset.json] [--concurrency 2] [--score-holdout]
// Runs the real judge (src/judge.ts + src/llm.ts) on each dataset case. Behind the llmScoring flag.
// Kill switches for the LLM backends still apply. Does not change routing thresholds.
import { execFileSync } from "node:child_process";
import { loadFlags } from "../src/flags.ts";
import { defaultComplete } from "../src/llm.ts";
import { repoStats, type GitExec } from "../src/repo-stats.ts";
import { datasetPath as asDatasetPath, defaultDatasetPath, DEFAULT_REPO, loadDataset, repoName } from "./dataset.ts";
import {
  buildReport,
  cachePathFor,
  judgeCases,
  loadCache,
  renderMarkdown,
  reportPathFor,
  writeReportJson,
} from "./report.ts";

const FLAGS_WITH_VALUE = new Set(["--concurrency", "--stats-dir", "--repo-stats-from", "--cache", "--out"]);

interface CliArgs {
  datasetPath: string;
  concurrency: number;
  statsDir?: string;
  cachePath?: string;
  outJson?: string;
  scoreHoldout: boolean;
}

function takeValue(argv: string[], i: number, flag: string): string {
  const v = argv[i];
  if (!v || v.startsWith("--")) throw new Error(`${flag} needs a value`);
  return v;
}

function parseConcurrency(raw: string | undefined): number {
  const concurrency = Number(raw ?? 2);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer");
  return concurrency;
}

function parseArgs(argv: string[]): CliArgs {
  const valued: Record<string, string> = {};
  const positional: string[] = [];
  let scoreHoldout = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--score-holdout") scoreHoldout = true;
    else if (FLAGS_WITH_VALUE.has(a)) valued[a] = takeValue(argv, ++i, a);
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else positional.push(a);
  }
  return {
    datasetPath: positional[0] ?? defaultDatasetPath(repoName(DEFAULT_REPO)),
    concurrency: parseConcurrency(valued["--concurrency"]),
    statsDir: valued["--repo-stats-from"] ?? valued["--stats-dir"],
    cachePath: valued["--cache"],
    outJson: valued["--out"],
    scoreHoldout,
  };
}

function gitIn(dir: string): GitExec {
  return (args, timeoutMs) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
}

try {
  const flags = await loadFlags();
  if (!flags.llmScoring) throw new Error("calibration runs the judge and is behind the llmScoring feature flag, which is off");

  const { datasetPath, concurrency, statsDir, cachePath, outJson, scoreHoldout } = parseArgs(process.argv.slice(2));
  const data = loadDataset(asDatasetPath(datasetPath));
  if (!data) throw new Error(`cannot read dataset ${datasetPath}`);

  const statsFrom = statsDir ?? "none";
  const stats = statsDir ? repoStats(gitIn(statsDir)) : undefined;
  console.error(statsDir ? `repo stats from ${statsDir}` : "repo stats: none (pass --repo-stats-from <carbon-checkout> to include them)");
  const cacheFile = cachePath ?? cachePathFor(datasetPath);
  const cache = loadCache(cacheFile);
  const complete = defaultComplete(undefined, undefined, flags);
  const runs = await judgeCases(data.cases, complete, {
    cache,
    cachePath: cacheFile,
    concurrency,
    stats,
    log: (msg) => console.error(msg),
  });
  const report = buildReport(datasetPath, data, runs, { repoStatsFrom: statsFrom, scoreHoldout });
  const jsonPath = outJson ?? reportPathFor(datasetPath);
  writeReportJson(jsonPath, report);
  console.log(renderMarkdown(report));
  console.error(`wrote ${jsonPath}; judge cache ${cacheFile}; failures ${report.failures.length}; repo stats ${statsFrom}`);
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
