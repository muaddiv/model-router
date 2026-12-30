#!/usr/bin/env node
// Usage: node eval/build-dataset.ts [--repo owner/name] [--limit N] [--out path] [--closed-after YYYY-MM-DD]
// Read-only GitHub. Auth: GITHUB_TOKEN / GH_TOKEN, else `gh auth token`. Never writes to GitHub.
import { NO_TOKEN_MESSAGE, resolveGitHubToken, GitHub } from "./github.ts";
import {
  DEFAULT_LIMIT,
  DEFAULT_REPO,
  assertResumeClosedAfter,
  buildDataset,
  datasetPath,
  defaultDatasetPath,
  loadDataset,
  parseClosedAfter,
  repoName,
} from "./dataset.ts";

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

try {
  const args = process.argv.slice(2);
  const repo = arg(args, "--repo") ?? DEFAULT_REPO;
  const limit = Number(arg(args, "--limit") ?? DEFAULT_LIMIT);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("--repo must be owner/name");
  const out = arg(args, "--out") ?? defaultDatasetPath(repoName(repo));
  const closedAfterRaw = arg(args, "--closed-after");
  const closedAfter = closedAfterRaw === undefined ? undefined : parseClosedAfter(closedAfterRaw);
  assertResumeClosedAfter(loadDataset(datasetPath(out)), closedAfter);
  const token = await resolveGitHubToken();
  if (!token) throw new Error(NO_TOKEN_MESSAGE);
  const data = await buildDataset(new GitHub({ token, requireToken: true }), { repo, limit, out, closedAfter, log: (msg) => console.error(msg) });
  const buckets = new Map<string, number>();
  for (const c of data.cases) {
    const id = c.changedLines < 30 ? "<30" : c.changedLines < 200 ? "30-199" : c.changedLines < 1000 ? "200-999" : "1000+";
    buckets.set(id, (buckets.get(id) ?? 0) + 1);
  }
  console.log(`wrote ${data.cases.length} cases to ${out}`);
  console.log(`repo ${data.repo}`);
  console.log(`linking: ${data.linking}`);
  console.log(`stratification buckets: ${[...buckets].map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
  console.log(`skipped: ${JSON.stringify(data.skipped)}`);
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
