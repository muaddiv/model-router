// Build a calibration dataset from closed GitHub issues that a merged PR closed.
// Linking uses GraphQL closedByPullRequestsReferences: GitHub's own "this PR closed this issue"
// edge, which is more reliable than parsing "Fixes #n" from bodies or treating a ClosedEvent
// commit SHA as a PR. When several PRs are listed, unmerged ones are ignored and the single
// remaining merged PR is kept. Two or more merged closers skip the issue (ambiguous size).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { GitHub } from "./github.ts";
import { diffStats, isMassRename, type FileChange } from "./paths.ts";

export const DEFAULT_REPO = "carbon-design-system/carbon";
export const DEFAULT_LIMIT = 150;

export interface DatasetCase {
  issueNumber: number;
  title: string;
  body: string;
  labels: string[];
  createdAt: string;
  closedAt: string;
  prNumber: number;
  filesTouched: number;
  changedLines: number;
  filesTouchedExcludingLockfilesSnapshots: number;
  changedLinesExcludingLockfilesSnapshots: number;
  changedPaths: string[];
  topLevelDirs: string[];
  mostlyTestsDocsSnapshots: boolean;
}

export interface DatasetFile {
  repo: string;
  builtAt: string;
  limit: number;
  linking: string;
  stratification: string;
  skipped: Record<string, number>;
  cases: DatasetCase[];
}

export interface ClosingPr {
  number: number;
  merged: boolean;
  title: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  authorLogin: string;
  closingIssueCount: number;
}

export interface CandidateIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  createdAt: string;
  closedAt: string;
  closers: ClosingPr[];
}

export type SkipReason =
  | "alreadyPresent"
  | "noMergedPr"
  | "multipleMergedPrs"
  | "multiIssuePr"
  | "dependencyBump"
  | "massRename"
  | "noFiles";

const LINKING =
  "GraphQL closedByPullRequestsReferences (includeClosedPrs). Unmerged closers are ignored; exactly one merged PR is required. Timeline ClosedEvent is not used: its closer is often a commit, not a PR.";

const STRATIFICATION =
  "Eligible issues are bucketed by the closing PR's additions+deletions into <30, 30-199, 200-999, 1000+. Cases are taken round-robin across buckets (newest closedAt first inside a bucket) so the set is not just the newest tickets. Existing cases in the output file keep their slots; new picks fill remaining bucket quotas.";

const LINE_BUCKETS = [
  { id: "<30", test: (n: number) => n < 30 },
  { id: "30-199", test: (n: number) => n >= 30 && n < 200 },
  { id: "200-999", test: (n: number) => n >= 200 && n < 1000 },
  { id: "1000+", test: (n: number) => n >= 1000 },
] as const;

const DEP_TITLE = /^(chore|build|fix)(\([^)]*\))?:?\s*(bump|upgrade|update)\b/i;
const DEP_AUTHOR = /^(dependabot(\[bot\])?|renovate(\[bot\])?|greenkeeper(\[bot\])?)$/i;
const DEP_LABEL = /^(dependencies|dependency|renovate|dependabot)$/i;

export function defaultDatasetPath(repo: string): string {
  return `eval/data/${repo.replace("/", "__")}.dataset.json`;
}

export function isDependencyBump(pr: ClosingPr, issueLabels: string[] = []): boolean {
  if (DEP_AUTHOR.test(pr.authorLogin)) return true;
  if (DEP_TITLE.test(pr.title) || /^bump\b/i.test(pr.title) || /\bchore\(deps\)/i.test(pr.title)) return true;
  return issueLabels.some((l) => DEP_LABEL.test(l));
}

/** Exactly one merged closing PR, or a skip reason. */
export function selectMergedCloser(issue: CandidateIssue): { pr: ClosingPr } | { skip: SkipReason } {
  const merged = issue.closers.filter((p) => p.merged);
  if (merged.length === 0) return { skip: "noMergedPr" };
  if (merged.length > 1) return { skip: "multipleMergedPrs" };
  const pr = merged[0]!;
  if (pr.closingIssueCount > 1) return { skip: "multiIssuePr" };
  if (isDependencyBump(pr, issue.labels)) return { skip: "dependencyBump" };
  return { pr };
}

export function lineBucket(changedLines: number): (typeof LINE_BUCKETS)[number]["id"] {
  return LINE_BUCKETS.find((b) => b.test(changedLines))!.id;
}

function bump(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

export function loadDataset(path: string): DatasetFile | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as DatasetFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

export function saveDataset(path: string, data: DatasetFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}

const ISSUES_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: CLOSED, first: 50, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number title body createdAt closedAt
        labels(first: 20) { nodes { name } }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
          nodes {
            number merged title additions deletions changedFiles
            author { login }
            closingIssuesReferences(first: 10) { totalCount }
          }
        }
      }
    }
  }
}`;

interface GqlIssue {
  number: number;
  title: string;
  body: string | null;
  createdAt: string;
  closedAt: string | null;
  labels: { nodes: { name: string }[] };
  closedByPullRequestsReferences: {
    nodes: {
      number: number;
      merged: boolean;
      title: string;
      additions: number;
      deletions: number;
      changedFiles: number;
      author: { login: string } | null;
      closingIssuesReferences: { totalCount: number };
    }[];
  };
}

export function parseIssueNode(n: GqlIssue): CandidateIssue | undefined {
  if (!n.closedAt) return undefined;
  return {
    number: n.number,
    title: n.title,
    body: n.body ?? "",
    labels: n.labels.nodes.map((l) => l.name),
    createdAt: n.createdAt,
    closedAt: n.closedAt,
    closers: n.closedByPullRequestsReferences.nodes.map((p) => ({
      number: p.number,
      merged: p.merged,
      title: p.title,
      additions: p.additions,
      deletions: p.deletions,
      changedFiles: p.changedFiles,
      authorLogin: p.author?.login ?? "",
      closingIssueCount: p.closingIssuesReferences.totalCount,
    })),
  };
}

export async function fetchClosedIssues(gh: GitHub, repo: string, scanCap: number): Promise<CandidateIssue[]> {
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`repo must be owner/name, got ${repo}`);
  const out: CandidateIssue[] = [];
  let cursor: string | null = null;
  while (out.length < scanCap) {
    type Page = {
      repository: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (GqlIssue | null)[] } } | null;
    };
    const data: Page = await gh.graphql<Page>(ISSUES_QUERY, { owner, name, cursor });
    if (!data.repository) throw new Error(`repository ${repo} not found`);
    for (const node of data.repository.issues.nodes) {
      if (!node) continue;
      const parsed = parseIssueNode(node);
      if (parsed) out.push(parsed);
      if (out.length >= scanCap) break;
    }
    if (!data.repository.issues.pageInfo.hasNextPage) break;
    cursor = data.repository.issues.pageInfo.endCursor;
  }
  return out;
}

interface RestFile {
  filename: string;
  additions: number;
  deletions: number;
  status: string;
}

export async function fetchPrFiles(gh: GitHub, repo: string, prNumber: number): Promise<FileChange[]> {
  const rows = await gh.restPages<RestFile>(`repos/${repo}/pulls/${prNumber}/files`);
  return rows.map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions, status: f.status }));
}

interface Eligible {
  issue: CandidateIssue;
  pr: ClosingPr;
  bucket: string;
}

function quotas(limit: number, existing: DatasetCase[]): Record<string, number> {
  const base = Math.floor(limit / LINE_BUCKETS.length);
  const extra = limit % LINE_BUCKETS.length;
  const want: Record<string, number> = {};
  LINE_BUCKETS.forEach((b, i) => {
    want[b.id] = base + (i < extra ? 1 : 0);
  });
  const have: Record<string, number> = {};
  for (const c of existing) {
    const id = lineBucket(c.changedLines);
    have[id] = (have[id] ?? 0) + 1;
  }
  const need: Record<string, number> = {};
  for (const b of LINE_BUCKETS) need[b.id] = Math.max(0, want[b.id]! - (have[b.id] ?? 0));
  return need;
}

/** Round-robin across buckets, newest closedAt first inside each bucket. */
export function pickStratified(eligible: Eligible[], need: Record<string, number>, already: Set<number>): Eligible[] {
  const pools = new Map<string, Eligible[]>();
  for (const b of LINE_BUCKETS) pools.set(b.id, []);
  for (const e of eligible) {
    if (already.has(e.issue.number)) continue;
    pools.get(e.bucket)!.push(e);
  }
  for (const list of pools.values()) list.sort((a, b) => b.issue.closedAt.localeCompare(a.issue.closedAt) || b.issue.number - a.issue.number);

  const picked: Eligible[] = [];
  const remaining = { ...need };
  let progress = true;
  while (progress) {
    progress = false;
    for (const b of LINE_BUCKETS) {
      if ((remaining[b.id] ?? 0) <= 0) continue;
      const next = pools.get(b.id)!.shift();
      if (!next) continue;
      picked.push(next);
      remaining[b.id]!--;
      progress = true;
    }
  }
  // If some buckets were thin, fill from whatever is left, still newest first.
  const leftover = [...pools.values()].flat().sort((a, b) => b.issue.closedAt.localeCompare(a.issue.closedAt));
  const stillNeed = Object.values(need).reduce((s, n) => s + n, 0) - picked.length;
  picked.push(...leftover.slice(0, Math.max(0, stillNeed)));
  return picked;
}

export interface BuildOptions {
  repo?: string;
  limit?: number;
  out?: string;
  scanCap?: number;
  now?: () => Date;
}

export async function buildDataset(gh: GitHub, opts: BuildOptions = {}): Promise<DatasetFile> {
  const repo = opts.repo ?? DEFAULT_REPO;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const out = opts.out ?? defaultDatasetPath(repo);
  const scanCap = opts.scanCap ?? Math.max(limit * 8, 400);
  const existing = loadDataset(out);
  const cases = existing?.cases.slice() ?? [];
  const skipped: Record<string, number> = {};
  const have = new Set(cases.map((c) => c.issueNumber));

  if (cases.length >= limit) {
    const done: DatasetFile = {
      repo,
      builtAt: (opts.now ?? (() => new Date()))().toISOString(),
      limit,
      linking: LINKING,
      stratification: STRATIFICATION,
      skipped,
      cases: cases.slice(0, limit),
    };
    saveDataset(out, done);
    return done;
  }

  const issues = await fetchClosedIssues(gh, repo, scanCap);
  const eligible: Eligible[] = [];
  for (const issue of issues) {
    if (have.has(issue.number)) {
      bump(skipped, "alreadyPresent");
      continue;
    }
    const sel = selectMergedCloser(issue);
    if ("skip" in sel) {
      bump(skipped, sel.skip);
      continue;
    }
    eligible.push({ issue, pr: sel.pr, bucket: lineBucket(sel.pr.additions + sel.pr.deletions) });
  }

  const need = quotas(limit, cases);
  const queue = pickStratified(eligible, need, have);

  for (const item of queue) {
    if (cases.length >= limit) break;
    const files = await fetchPrFiles(gh, repo, item.pr.number);
    if (!files.length) {
      bump(skipped, "noFiles");
      continue;
    }
    if (isMassRename(files)) {
      bump(skipped, "massRename");
      continue;
    }
    const stats = diffStats(files);
    cases.push({
      issueNumber: item.issue.number,
      title: item.issue.title,
      body: item.issue.body,
      labels: item.issue.labels,
      createdAt: item.issue.createdAt,
      closedAt: item.issue.closedAt,
      prNumber: item.pr.number,
      ...stats,
    });
    have.add(item.issue.number);
    const snapshot: DatasetFile = {
      repo,
      builtAt: (opts.now ?? (() => new Date()))().toISOString(),
      limit,
      linking: LINKING,
      stratification: STRATIFICATION,
      skipped,
      cases,
    };
    saveDataset(out, snapshot);
  }

  // If mass-rename / empty diffs left us short, try remaining eligible issues not yet queued.
  if (cases.length < limit) {
    const queued = new Set(queue.map((q) => q.issue.number));
    const rest = eligible
      .filter((e) => !have.has(e.issue.number) && !queued.has(e.issue.number))
      .sort((a, b) => b.issue.closedAt.localeCompare(a.issue.closedAt));
    for (const item of rest) {
      if (cases.length >= limit) break;
      const files = await fetchPrFiles(gh, repo, item.pr.number);
      if (!files.length) {
        bump(skipped, "noFiles");
        continue;
      }
      if (isMassRename(files)) {
        bump(skipped, "massRename");
        continue;
      }
      cases.push({
        issueNumber: item.issue.number,
        title: item.issue.title,
        body: item.issue.body,
        labels: item.issue.labels,
        createdAt: item.issue.createdAt,
        closedAt: item.issue.closedAt,
        prNumber: item.pr.number,
        ...diffStats(files),
      });
      have.add(item.issue.number);
      saveDataset(out, {
        repo,
        builtAt: (opts.now ?? (() => new Date()))().toISOString(),
        limit,
        linking: LINKING,
        stratification: STRATIFICATION,
        skipped,
        cases,
      });
    }
  }

  const result: DatasetFile = {
    repo,
    builtAt: (opts.now ?? (() => new Date()))().toISOString(),
    limit,
    linking: LINKING,
    stratification: STRATIFICATION,
    skipped,
    cases,
  };
  saveDataset(out, result);
  return result;
}
