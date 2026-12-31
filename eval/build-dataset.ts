#!/usr/bin/env node
// Usage: node eval/build-dataset.ts [--repo owner/name]... [--limit N] [--out path] [--closed-after YYYY-MM-DD]
// Read-only GitHub. Auth: GITHUB_TOKEN / GH_TOKEN, else `gh auth token`. Never writes to GitHub.
import { NO_TOKEN_MESSAGE, resolveGitHubToken, GitHub } from "./github.ts";
import {
  DEFAULT_LIMIT,
  DEFAULT_REPO,
  assertResumeClosedAfter,
  assertResumeFilters,
  assertResumeRepos,
  buildDataset,
  datasetPath,
  datasetRepos,
  defaultDatasetOut,
  isMultiRepoFile,
  loadDataset,
  parseClosedAfter,
  parseRepoList,
} from "./dataset.ts";

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

function allArgs(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== name) continue;
    const v = args[i + 1];
    if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
    out.push(v);
  }
  return out;
}

try {
  const args = process.argv.slice(2);
  const listed = allArgs(args, "--repo");
  const rawRepos = listed.length ? listed : [DEFAULT_REPO];
  for (const repo of rawRepos) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("--repo must be owner/name");
  }
  const repos = parseRepoList(rawRepos);
  const limit = Number(arg(args, "--limit") ?? DEFAULT_LIMIT);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
  const out = arg(args, "--out") ?? defaultDatasetOut(repos);
  const closedAfterRaw = arg(args, "--closed-after");
  const closedAfter = closedAfterRaw === undefined ? undefined : parseClosedAfter(closedAfterRaw);
  const existing = loadDataset(datasetPath(out));
  assertResumeRepos(existing, repos);
  assertResumeClosedAfter(existing, closedAfter);
  assertResumeFilters(existing);
  const token = await resolveGitHubToken();
  if (!token) throw new Error(NO_TOKEN_MESSAGE);
  const data = await buildDataset(new GitHub({ token, requireToken: true }), {
    repos,
    limit,
    out,
    closedAfter,
    log: (msg) => console.error(msg),
  });
  const buckets = new Map<string, number>();
  for (const c of data.cases) {
    const id = c.changedLines < 30 ? "<30" : c.changedLines < 200 ? "30-199" : c.changedLines < 1000 ? "200-999" : "1000+";
    buckets.set(id, (buckets.get(id) ?? 0) + 1);
  }
  console.log(`wrote ${data.cases.length} cases to ${out}`);
  const fileRepos = datasetRepos(data);
  if (isMultiRepoFile(data)) console.log(`repos ${fileRepos.join(", ")}`);
  else console.log(`repo ${fileRepos.join(", ")}`);
  console.log(`linking: ${data.linking}`);
  console.log(`stratification buckets: ${[...buckets].map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
  if (isMultiRepoFile(data)) {
    for (const repo of fileRepos) {
      console.log(`skipped ${repo}: ${JSON.stringify(data.skippedByRepo?.[repo] ?? {})}`);
    }
    console.log(`skipped total: ${JSON.stringify(data.skipped)}`);
  } else {
    console.log(`skipped: ${JSON.stringify(data.skipped)}`);
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
