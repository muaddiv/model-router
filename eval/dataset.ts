// Build a calibration dataset from closed GitHub issues that a merged PR closed.
// Linking uses GraphQL closedByPullRequestsReferences: GitHub's own "this PR closed this issue"
// edge, which is more reliable than parsing "Fixes #n" from bodies or treating a ClosedEvent
// commit SHA as a PR. When several PRs are listed, unmerged ones are ignored and the single
// remaining merged PR is kept. Two or more merged closers skip the issue (ambiguous size).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { GitHub } from "./github.ts";
import { diffStats, isMassRename, mostlyTestsDocsSnapshots, type FileChange } from "./paths.ts";

export const DEFAULT_REPO = "carbon-design-system/carbon";
export const DEFAULT_LIMIT = 150;

export interface DatasetCase {
  /** owner/name of the GitHub repo this case was built from. */
  repo: string;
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
  /**
   * True when the merged closing PR's author is a bot-typed GitHub account.
   * Always set on newly built cases. Absent on older files, which means unknown.
   */
  botAuthored?: boolean;
  /** The repo's GitHub primary language when built. Absent on older files or when GitHub reports none. */
  language?: string;
  /**
   * Per-file additions and deletions from the same PR files fetch as `changedPaths`.
   * Absent on older files.
   */
  changedFiles?: { path: string; additions: number; deletions: number }[];
  /**
   * False when the listed files do not cover the PR's additions+deletions or changed-file count
   * (GitHub caps the files listing). Absent on older files.
   */
  filesComplete?: boolean;
}

interface DatasetFileBase {
  builtAt: string;
  limit: number;
  linking: string;
  stratification: string;
  skipped: Record<string, number>;
  cases: DatasetCase[];
  /** Inclusive UTC cutoff (`YYYY-MM-DD`) used to build this file. Absent on older files and unflagged builds. */
  closedAfter?: string;
  /** Active build filters. Absent on older files, which means none. */
  filters?: string[];
}

/** Single-repo file. Cases that omitted `repo` inherit this value on load. */
export interface SingleRepoDatasetFile extends DatasetFileBase {
  repo: string;
  repos?: undefined;
  skippedByRepo?: undefined;
}

/** Multi-repo file. Every case already carries `repo`. There is no file-level `repo`. */
export interface MultiRepoDatasetFile extends DatasetFileBase {
  repos: string[];
  repo?: undefined;
  /** Per-repo skip counts. */
  skippedByRepo?: Record<string, Record<string, number>>;
}

export type DatasetFile = SingleRepoDatasetFile | MultiRepoDatasetFile;

export function isMultiRepoFile(file: DatasetFile): file is MultiRepoDatasetFile {
  return Array.isArray(file.repos);
}

/** Repos named by the file, in recorded order. Callers that need a case's repo read `case.repo`. */
export function datasetRepos(file: DatasetFile): string[] {
  return isMultiRepoFile(file) ? file.repos.slice() : [file.repo];
}

export interface ClosingPr {
  number: number;
  merged: boolean;
  title: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  authorLogin: string;
  /** GraphQL `__typename` of the PR author. `Bot` when GitHub typed the author as a bot. Empty when omitted. */
  authorType: string;
  closingIssueCount: number;
  /** nameWithOwner of the PR. Empty when GraphQL omitted it. */
  repository: string;
}

export interface CandidateIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  createdAt: string;
  closedAt: string;
  closers: ClosingPr[];
  repo: string;
}

export type SkipReason =
  | "alreadyPresent"
  | "tooOld"
  | "noMergedPr"
  | "multipleMergedPrs"
  | "multiIssuePr"
  | "dependencyBump"
  | "depReleaseBot"
  | "massRename"
  | "noFiles"
  | "crossRepoPr"
  | "fetchError"
  | "docsOrTestsOnly";

/**
 * Always-on build markers recorded on new dataset files. Later markers append to this list.
 * `botAuthored` is not a skip: it records that every new case carries the `botAuthored` flag,
 * so the existing filters resume guard refuses mixing with older files.
 * `perFileLines` is not a skip: it records that every new case carries `changedFiles` and `filesComplete`.
 * `language` is not a skip: it records that new cases carry the repo's primary language.
 */
export const BUILD_FILTERS = ["docsOrTestsOnly", "depReleaseBot", "botAuthored", "perFileLines", "language"];

/**
 * Exact GitHub logins of dependency-update and release bots. Match is the full login,
 * case-insensitive, never a `[bot]` suffix pattern, so agent accounts stay eligible.
 * GraphQL `author.login` omits the `[bot]` suffix that REST shows, so both spellings
 * are listed.
 *
 * github-actions is treated as a release bot. It can open other PRs, but a merged
 * closer from that account on these calibration repos is release or version work
 * (for example vite `release: v8.4.3`), which is not the work the router sends to
 * an agent. Title matching alone misses those release titles.
 */
export const DEP_RELEASE_BOT_LOGINS = [
  "dependabot",
  "dependabot[bot]",
  "renovate",
  "renovate[bot]",
  "greenkeeper",
  "greenkeeper[bot]",
  "snyk-bot",
  "depfu",
  "depfu[bot]",
  "pyup-bot",
  "release-please",
  "release-please[bot]",
  "changeset-bot",
  "changesets-bot",
  "semantic-release-bot",
  "github-actions",
  "github-actions[bot]",
] as const;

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
const DEP_LABEL = /^(dependencies|dependency|renovate|dependabot)$/i;
const DEP_RELEASE_BOTS = new Set(DEP_RELEASE_BOT_LOGINS.map((login) => login.toLowerCase()));

export interface RepoName {
  value: string;
}

export const repoName = (value: string): RepoName => ({ value });

/** Inclusive UTC calendar day. CLI parses `--closed-after` into this once. */
export interface ClosedAfter {
  value: string;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseClosedAfter(raw: string): ClosedAfter {
  const m = DAY.exec(raw);
  if (!m) throw new Error("--closed-after must be YYYY-MM-DD");
  const utc = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (utc.toISOString().slice(0, 10) !== raw) throw new Error("--closed-after must be YYYY-MM-DD");
  return { value: raw };
}

function closedOnOrAfter(closedAt: string, cutoff: ClosedAfter): boolean {
  const closed = Date.parse(closedAt);
  const start = Date.parse(`${cutoff.value}T00:00:00Z`);
  return Number.isFinite(closed) && closed >= start;
}

export function defaultDatasetPath(repo: RepoName): string {
  return `eval/data/${repo.value.replace("/", "__")}.dataset.json`;
}

export function defaultDatasetOut(repos: string[]): string {
  if (repos.length === 1) return defaultDatasetPath(repoName(repos[0]!));
  return `eval/data/${repos.map((r) => r.replace("/", "__")).join("+")}.dataset.json`;
}

function depTitle(title: string): boolean {
  if (DEP_TITLE.test(title)) return true;
  if (/^bump\b/i.test(title)) return true;
  return /\bchore\(deps\)/i.test(title);
}

export function isDependencyBump(pr: ClosingPr, issueLabels: string[] = []): boolean {
  if (depTitle(pr.title)) return true;
  return issueLabels.some((l) => DEP_LABEL.test(l));
}

/** True when the closing PR author login is on the dependency/release bot list. */
export function isDepReleaseBot(pr: ClosingPr): boolean {
  return DEP_RELEASE_BOTS.has(pr.authorLogin.toLowerCase());
}

/**
 * True when GitHub typed the author as a Bot, or the login ends in `[bot]`.
 * GraphQL `author.login` usually omits that suffix, so `__typename` is the main signal.
 */
export function isBotAuthored(pr: ClosingPr): boolean {
  if (pr.authorType === "Bot") return true;
  return pr.authorLogin.toLowerCase().endsWith("[bot]");
}

/** Exactly one merged closing PR, or a skip reason. */
export function selectMergedCloser(issue: CandidateIssue): { pr: ClosingPr } | { skip: SkipReason } {
  const merged = issue.closers.filter((p) => p.merged);
  if (merged.length === 0) return { skip: "noMergedPr" };
  if (merged.length > 1) return { skip: "multipleMergedPrs" };
  const pr = merged[0]!;
  if (pr.closingIssueCount > 1) return { skip: "multiIssuePr" };
  if (crossRepo(pr, issue)) return { skip: "crossRepoPr" };
  if (isDepReleaseBot(pr)) return { skip: "depReleaseBot" };
  if (isDependencyBump(pr, issue.labels)) return { skip: "dependencyBump" };
  return { pr };
}

function crossRepo(pr: ClosingPr, issue: CandidateIssue): boolean {
  if (!pr.repository) return false;
  if (!issue.repo) return false;
  return pr.repository !== issue.repo;
}

export interface LineCount {
  value: number;
}

export function lineBucket(changedLines: LineCount): (typeof LINE_BUCKETS)[number]["id"] {
  return LINE_BUCKETS.find((b) => b.test(changedLines.value))!.id;
}

interface SkipBook {
  counts: Record<string, number>;
}

function bump(skipped: SkipBook, reason: SkipReason): void {
  skipped.counts[reason] = (skipped.counts[reason] ?? 0) + 1;
}

export interface DatasetPath {
  value: string;
}

export const datasetPath = (value: string): DatasetPath => ({ value });

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

function isRepoName(value: unknown): value is string {
  return typeof value === "string" && REPO_NAME.test(value);
}

function requireRepoName(value: unknown): string {
  if (!isRepoName(value)) throw new Error(`repo must be owner/name, got ${value}`);
  return value;
}

function missingRepo(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** Validate owner/name values and drop later duplicates, keeping first-seen order. */
export function parseRepoList(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const repo = requireRepoName(value);
    if (seen.has(repo)) continue;
    seen.add(repo);
    out.push(repo);
  }
  if (!out.length) throw new Error("repo must be owner/name");
  return out;
}

function parseReposField(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new Error("repos must be a non-empty owner/name list");
  return parseRepoList(value.map((v) => String(v)));
}

function parseMultiRepoCase(c: DatasetCase, allowed: Set<string>): DatasetCase {
  if (missingRepo(c.repo)) throw new Error("multi-repo case must record repo");
  const repo = requireRepoName(c.repo);
  if (!allowed.has(repo)) throw new Error(`case repo ${repo} is not in repos`);
  return { ...c, repo };
}

function parseSingleRepoCase(c: DatasetCase, fileRepo: string): DatasetCase {
  const repo = missingRepo(c.repo) ? fileRepo : requireRepoName(c.repo);
  return { ...c, repo };
}

function parseMultiRepoFile(file: DatasetFileBase & { repo?: unknown; repos?: unknown; skippedByRepo?: Record<string, Record<string, number>> }, repos: string[]): MultiRepoDatasetFile {
  const allowed = new Set(repos);
  const cases = (file.cases ?? []).map((c) => parseMultiRepoCase(c, allowed));
  const { repo: _repo, ...rest } = file;
  return { ...rest, repos, cases };
}

function parseSingleRepoFile(file: DatasetFileBase & { repo?: unknown; repos?: unknown }): SingleRepoDatasetFile {
  const fileRepo = requireRepoName(file.repo);
  const cases = (file.cases ?? []).map((c) => parseSingleRepoCase(c, fileRepo));
  const { repos: _repos, skippedByRepo: _skippedByRepo, ...rest } = file as DatasetFileBase & {
    repo?: unknown;
    repos?: unknown;
    skippedByRepo?: unknown;
  };
  return { ...rest, repo: fileRepo, cases };
}

/**
 * Single-repo files: cases that omit `repo` inherit the file-level repo.
 * Multi-repo files (`repos` present): every case must already carry `repo`. Inheritance is refused
 * so a missing case repo cannot pick up the wrong owner/name.
 */
export function parseDatasetFile(raw: unknown): DatasetFile {
  if (!raw || typeof raw !== "object") throw new Error("dataset file is not an object");
  const file = raw as DatasetFileBase & { repo?: unknown; repos?: unknown; skippedByRepo?: Record<string, Record<string, number>> };
  const repos = parseReposField(file.repos);
  if (repos) return parseMultiRepoFile(file, repos);
  return parseSingleRepoFile(file);
}

export function loadDataset(path: DatasetPath): DatasetFile | undefined {
  try {
    return parseDatasetFile(JSON.parse(readFileSync(path.value, "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

function cutoffLabel(value: string | undefined): string {
  return value ?? "none";
}

export function fileRepoSet(file: DatasetFile): string[] {
  return [...new Set(datasetRepos(file))].sort();
}

function sameRepoSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Existing --out files keep their cases only when this run uses the same repo set. */
export function assertResumeRepos(existing: DatasetFile | undefined, repos: string[]): void {
  if (!existing) return;
  const fileSet = fileRepoSet(existing);
  const runSet = [...new Set(repos)].sort();
  if (sameRepoSet(fileSet, runSet)) return;
  throw new Error(
    `existing dataset repos are ${fileSet.join(", ")}, this run is ${runSet.join(", ")}; pass a new --out path`,
  );
}

/** Existing --out files keep their cases only when this run uses the same closedAfter. */
export function assertResumeClosedAfter(existing: DatasetFile | undefined, closedAfter: ClosedAfter | undefined): void {
  if (!existing) return;
  const fileCutoff = existing.closedAfter;
  const runCutoff = closedAfter?.value;
  if (fileCutoff === runCutoff) return;
  throw new Error(
    `existing dataset closedAfter is ${cutoffLabel(fileCutoff)}, this run is ${cutoffLabel(runCutoff)}; pass a new --out path`,
  );
}

function recordedFilters(file: DatasetFile): string[] {
  return [...(file.filters ?? [])].map(String).sort();
}

function filtersLabel(filters: string[]): string {
  return filters.length ? filters.join(", ") : "none";
}

function sameFilters(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Existing --out files keep their cases only when this run uses the same filters. Missing `filters` means none. */
export function assertResumeFilters(existing: DatasetFile | undefined, filters: string[] = BUILD_FILTERS): void {
  if (!existing) return;
  const fileFilters = recordedFilters(existing);
  const runFilters = [...filters].sort();
  if (sameFilters(fileFilters, runFilters)) return;
  throw new Error(
    `existing dataset filters are ${filtersLabel(fileFilters)}, this run is ${filtersLabel(runFilters)}; pass a new --out path`,
  );
}

export function saveDataset(path: DatasetPath, data: DatasetFile): void {
  mkdirSync(dirname(path.value), { recursive: true });
  writeFileSync(path.value, `${JSON.stringify(diskBody(data), null, 2)}\n`);
}

function diskBody(data: DatasetFile): DatasetFile {
  if (isMultiRepoFile(data)) {
    const { repo: _repo, ...rest } = data as MultiRepoDatasetFile & { repo?: string };
    return rest;
  }
  const { repos: _repos, skippedByRepo: _skippedByRepo, ...rest } = data as SingleRepoDatasetFile & {
    repos?: string[];
    skippedByRepo?: Record<string, Record<string, number>>;
  };
  return rest;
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
            author { login __typename }
            closingIssuesReferences(first: 10) { totalCount }
            repository { nameWithOwner }
          }
        }
      }
    }
  }
}`;

const ISSUES_SEARCH_QUERY = `
query($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 50, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on Issue {
        number title body createdAt closedAt
        labels(first: 20) { nodes { name } }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
          nodes {
            number merged title additions deletions changedFiles
            author { login __typename }
            closingIssuesReferences(first: 10) { totalCount }
            repository { nameWithOwner }
          }
        }
      }
    }
  }
}`;

interface GqlPr {
  number: number;
  merged: boolean;
  title: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  author: { login: string; __typename?: string } | null;
  closingIssuesReferences: { totalCount: number };
  repository?: { nameWithOwner: string } | null;
}

interface GqlIssue {
  number: number;
  title: string;
  body: string | null;
  createdAt: string;
  closedAt: string | null;
  labels: { nodes: { name: string }[] };
  closedByPullRequestsReferences: { nodes: GqlPr[] };
}

const parseCloser = (p: GqlPr): ClosingPr => ({
  number: p.number,
  merged: p.merged,
  title: p.title,
  additions: p.additions,
  deletions: p.deletions,
  changedFiles: p.changedFiles,
  authorLogin: p.author?.login ?? "",
  authorType: p.author?.__typename ?? "",
  closingIssueCount: p.closingIssuesReferences.totalCount,
  repository: p.repository?.nameWithOwner ?? "",
});

export function parseIssueNode(n: GqlIssue, repo = ""): CandidateIssue | undefined {
  if (!n.closedAt) return undefined;
  return {
    number: n.number,
    title: n.title,
    body: n.body ?? "",
    labels: n.labels.nodes.map((l) => l.name),
    createdAt: n.createdAt,
    closedAt: n.closedAt,
    closers: n.closedByPullRequestsReferences.nodes.map(parseCloser),
    repo,
  };
}

interface IssuePage {
  repository: { issues: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (GqlIssue | null)[] } } | null;
}

interface SearchPage {
  search: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: (GqlIssue | Record<string, never> | null)[] } | null;
}

function isGqlIssue(node: GqlIssue | Record<string, never> | null): node is GqlIssue {
  return !!node && typeof (node as GqlIssue).number === "number" && "closedByPullRequestsReferences" in node;
}

function takeParsed(nodes: (GqlIssue | Record<string, never> | null)[], out: CandidateIssue[], scanCap: number, repo: string): void {
  for (const node of nodes) {
    if (!isGqlIssue(node)) continue;
    const parsed = parseIssueNode(node, repo);
    if (parsed) out.push(parsed);
    if (out.length >= scanCap) return;
  }
}

export interface ScanQuery {
  repo: RepoName;
  scanCap: number;
  closedAfter?: ClosedAfter;
}

interface FetchedPage {
  nodes: (GqlIssue | Record<string, never> | null)[];
  hasNextPage: boolean;
  endCursor: string | null;
}

async function fetchIssuePage(gh: GitHub, query: ScanQuery, cursor: string | null): Promise<FetchedPage> {
  if (query.closedAfter) {
    const q = `repo:${query.repo.value} is:issue is:closed closed:>=${query.closedAfter.value} sort:updated-desc`;
    const data: SearchPage = await gh.graphql<SearchPage>(ISSUES_SEARCH_QUERY, { q, cursor });
    if (!data.search) throw new Error(`repository ${query.repo.value} not found`);
    return { nodes: data.search.nodes, hasNextPage: data.search.pageInfo.hasNextPage, endCursor: data.search.pageInfo.endCursor };
  }
  const [owner, name] = query.repo.value.split("/");
  const data: IssuePage = await gh.graphql<IssuePage>(ISSUES_QUERY, { owner, name, cursor });
  if (!data.repository) throw new Error(`repository ${query.repo.value} not found`);
  return {
    nodes: data.repository.issues.nodes,
    hasNextPage: data.repository.issues.pageInfo.hasNextPage,
    endCursor: data.repository.issues.pageInfo.endCursor,
  };
}

export async function fetchClosedIssues(gh: GitHub, query: ScanQuery): Promise<CandidateIssue[]> {
  const [owner, name] = query.repo.value.split("/");
  if (!owner || !name) throw new Error(`repo must be owner/name, got ${query.repo.value}`);
  const out: CandidateIssue[] = [];
  let cursor: string | null = null;
  while (out.length < query.scanCap) {
    const page = await fetchIssuePage(gh, query, cursor);
    takeParsed(page.nodes, out, query.scanCap, query.repo.value);
    if (!page.hasNextPage) break;
    cursor = page.endCursor;
  }
  return out;
}

interface RestFile {
  filename: string;
  additions: number;
  deletions: number;
  status: string;
}

export interface PullRef {
  repo: RepoName;
  prNumber: number;
}

export async function fetchPrFiles(gh: GitHub, pull: PullRef): Promise<FileChange[]> {
  const rows = await gh.restPages<RestFile>(`repos/${pull.repo.value}/pulls/${pull.prNumber}/files`);
  return rows.map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions, status: f.status }));
}

export interface Eligible {
  issue: CandidateIssue;
  pr: ClosingPr;
  bucket: string;
}

function quotas(limit: LineCount, existing: DatasetCase[]): Record<string, number> {
  const n = limit.value;
  const base = Math.floor(n / LINE_BUCKETS.length);
  const extra = n % LINE_BUCKETS.length;
  const want: Record<string, number> = {};
  LINE_BUCKETS.forEach((b, i) => {
    want[b.id] = base + (i < extra ? 1 : 0);
  });
  const have: Record<string, number> = {};
  for (const c of existing) {
    const id = lineBucket({ value: c.changedLines });
    have[id] = (have[id] ?? 0) + 1;
  }
  const need: Record<string, number> = {};
  for (const b of LINE_BUCKETS) need[b.id] = Math.max(0, want[b.id]! - (have[b.id] ?? 0));
  return need;
}

const byNewest = (a: Eligible, b: Eligible) => b.issue.closedAt.localeCompare(a.issue.closedAt) || b.issue.number - a.issue.number;

function fillPools(eligible: Eligible[], already: Set<number>): Map<string, Eligible[]> {
  const pools = new Map<string, Eligible[]>();
  for (const b of LINE_BUCKETS) pools.set(b.id, []);
  for (const e of eligible) {
    if (!already.has(e.issue.number)) pools.get(e.bucket)!.push(e);
  }
  for (const list of pools.values()) list.sort(byNewest);
  return pools;
}

function takeRoundRobin(pools: Map<string, Eligible[]>, need: Record<string, number>): Eligible[] {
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
  return picked;
}

/** Round-robin across buckets, newest closedAt first inside each bucket. */
export function pickStratified(eligible: Eligible[], need: Record<string, number>, already: Set<number>): Eligible[] {
  const pools = fillPools(eligible, already);
  const picked = takeRoundRobin(pools, need);
  const leftover = [...pools.values()].flat().sort(byNewest);
  const stillNeed = Object.values(need).reduce((s, n) => s + n, 0) - picked.length;
  picked.push(...leftover.slice(0, Math.max(0, stillNeed)));
  return picked;
}

export interface BuildOptions {
  repo?: string;
  repos?: string[];
  limit?: number;
  out?: string;
  scanCap?: number;
  now?: () => Date;
  log?: (msg: string) => void;
  closedAfter?: ClosedAfter;
}

const LANGUAGE_QUERY = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { primaryLanguage { name } }
}`;

async function fetchLanguage(gh: GitHub, repo: RepoName): Promise<string | undefined> {
  const [owner, name] = repo.value.split("/") as [string, string];
  const data = await gh.graphql<{ repository?: { primaryLanguage?: { name: string } | null } | null }>(LANGUAGE_QUERY, { owner, name });
  return data.repository?.primaryLanguage?.name;
}

interface BuildState {
  gh: GitHub;
  repos: string[];
  repo: string;
  limit: number;
  out: string;
  now: () => Date;
  cases: DatasetCase[];
  skipped: SkipBook;
  skippedByRepo: Record<string, Record<string, number>>;
  have: Set<number>;
  log: (msg: string) => void;
  closedAfter?: ClosedAfter;
  keptBots: Record<string, number>;
  language?: string;
}

function resolveRepos(opts: BuildOptions): string[] {
  if (opts.repos?.length) return parseRepoList(opts.repos);
  return parseRepoList([opts.repo ?? DEFAULT_REPO]);
}

function casesFor(state: BuildState, repo: string): DatasetCase[] {
  return state.cases.filter((c) => c.repo === repo);
}

function sumSkipped(byRepo: Record<string, Record<string, number>>): Record<string, number> {
  const total: Record<string, number> = {};
  for (const counts of Object.values(byRepo)) {
    for (const [reason, n] of Object.entries(counts)) total[reason] = (total[reason] ?? 0) + n;
  }
  return total;
}

function snapshot(state: BuildState): DatasetFile {
  const multi = state.repos.length > 1;
  const base: DatasetFileBase = {
    builtAt: state.now().toISOString(),
    limit: state.limit,
    linking: LINKING,
    stratification: STRATIFICATION,
    skipped: multi ? sumSkipped(state.skippedByRepo) : state.skipped.counts,
    cases: state.cases,
    filters: BUILD_FILTERS.slice(),
  };
  if (state.closedAfter) base.closedAfter = state.closedAfter.value;
  if (multi) {
    return { ...base, repos: state.repos.slice(), skippedByRepo: state.skippedByRepo };
  }
  return { ...base, repo: state.repo };
}

function persist(state: BuildState): DatasetFile {
  const data = snapshot(state);
  saveDataset(datasetPath(state.out), data);
  return data;
}

const listedLines = (files: FileChange[]): number =>
  files.reduce((s, f) => s + (Number(f.additions) || 0) + (Number(f.deletions) || 0), 0);

/** True when the fetched file list covers the PR totals GitHub already reported. */
export function filesCoverPr(files: FileChange[], pr: Pick<ClosingPr, "additions" | "deletions" | "changedFiles">): boolean {
  if (pr.changedFiles > 0 && files.length < pr.changedFiles) return false;
  return listedLines(files) >= (Number(pr.additions) || 0) + (Number(pr.deletions) || 0);
}

function toCase(item: Eligible, files: FileChange[], repo: string, language: string | undefined): DatasetCase {
  return {
    repo,
    ...(language ? { language } : {}),
    issueNumber: item.issue.number,
    title: item.issue.title,
    body: item.issue.body,
    labels: item.issue.labels,
    createdAt: item.issue.createdAt,
    closedAt: item.issue.closedAt,
    prNumber: item.pr.number,
    ...diffStats(files),
    botAuthored: isBotAuthored(item.pr),
    changedFiles: files.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })),
    filesComplete: filesCoverPr(files, item.pr),
  };
}

async function tryAdd(state: BuildState, item: Eligible): Promise<void> {
  try {
    const files = await fetchPrFiles(state.gh, { repo: repoName(state.repo), prNumber: item.pr.number });
    if (!files.length) {
      bump(state.skipped, "noFiles");
      persist(state);
      return;
    }
    if (isMassRename(files)) {
      bump(state.skipped, "massRename");
      persist(state);
      return;
    }
    if (mostlyTestsDocsSnapshots(files)) {
      bump(state.skipped, "docsOrTestsOnly");
      persist(state);
      return;
    }
    state.cases.push(toCase(item, files, state.repo, state.language));
    state.have.add(item.issue.number);
    noteKeptBot(state, item.pr);
    persist(state);
    const n = casesFor(state, state.repo).length;
    if (state.repos.length === 1) {
      if (state.cases.length % 10 === 0) state.log(`progress: ${state.cases.length}/${state.limit} cases`);
    } else if (n % 10 === 0) {
      state.log(`progress: ${state.repo} ${n}/${state.limit} cases`);
    }
  } catch (e) {
    bump(state.skipped, "fetchError");
    persist(state);
    state.log(`skip issue ${item.issue.number} PR ${item.pr.number}: ${(e as Error).message}`);
  }
}

async function fillFrom(state: BuildState, items: Eligible[]): Promise<void> {
  for (const item of items) {
    if (casesFor(state, state.repo).length >= state.limit) return;
    await tryAdd(state, item);
  }
}

function classify(issues: CandidateIssue[], state: BuildState): Eligible[] {
  const eligible: Eligible[] = [];
  for (const issue of issues) {
    if (state.have.has(issue.number)) {
      bump(state.skipped, "alreadyPresent");
      continue;
    }
    if (state.closedAfter && !closedOnOrAfter(issue.closedAt, state.closedAfter)) {
      bump(state.skipped, "tooOld");
      continue;
    }
    const sel = selectMergedCloser(issue);
    if ("skip" in sel) {
      bump(state.skipped, sel.skip);
      continue;
    }
    eligible.push({ issue, pr: sel.pr, bucket: lineBucket({ value: sel.pr.additions + sel.pr.deletions }) });
  }
  return eligible;
}

function leftoverEligible(eligible: Eligible[], queued: Set<number>, have: Set<number>): Eligible[] {
  return eligible.filter((e) => !have.has(e.issue.number) && !queued.has(e.issue.number)).sort(byNewest);
}

function noteKeptBot(state: BuildState, pr: ClosingPr): void {
  if (pr.authorType !== "Bot") return;
  const login = pr.authorLogin || "(unknown)";
  state.keptBots[login] = (state.keptBots[login] ?? 0) + 1;
}

function keptBotsLabel(counts: Record<string, number>): string {
  const parts = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([login, n]) => `${login}=${n}`);
  return parts.length ? parts.join(", ") : "none";
}

function trimRepo(state: BuildState, repo: string): void {
  const kept = casesFor(state, repo).slice(0, state.limit);
  const keep = new Set(kept);
  state.cases = state.cases.filter((c) => c.repo !== repo || keep.has(c));
}

async function fillRepo(state: BuildState, repo: string, scanCap: number): Promise<void> {
  state.repo = repo;
  state.skipped = { counts: {} };
  state.keptBots = {};
  state.have = new Set(casesFor(state, repo).map((c) => c.issueNumber));
  const existing = casesFor(state, repo);
  if (existing.length >= state.limit) {
    trimRepo(state, repo);
    state.skippedByRepo[repo] = state.skipped.counts;
    persist(state);
    return;
  }

  state.language = await fetchLanguage(state.gh, repoName(repo));
  state.log(`scanning closed issues in ${repo} (cap ${scanCap})`);
  const eligible = classify(
    await fetchClosedIssues(state.gh, { repo: repoName(repo), scanCap, closedAfter: state.closedAfter }),
    state,
  );
  state.log(`eligible ${eligible.length} after linking filters`);
  const queue = pickStratified(eligible, quotas({ value: state.limit }, existing), state.have);
  await fillFrom(state, queue);
  if (casesFor(state, repo).length < state.limit) {
    const queued = new Set(queue.map((q) => q.issue.number));
    await fillFrom(state, leftoverEligible(eligible, queued, state.have));
  }
  state.skippedByRepo[repo] = { ...state.skipped.counts };
  state.log(`kept bot authors ${repo}: ${keptBotsLabel(state.keptBots)}`);
  persist(state);
}

export async function buildDataset(gh: GitHub, opts: BuildOptions = {}): Promise<DatasetFile> {
  const repos = resolveRepos(opts);
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const out = opts.out ?? defaultDatasetOut(repos);
  const existing = loadDataset(datasetPath(out));
  assertResumeRepos(existing, repos);
  assertResumeClosedAfter(existing, opts.closedAfter);
  assertResumeFilters(existing);
  const cases = existing?.cases.slice() ?? [];
  const state: BuildState = {
    gh,
    repos,
    repo: repos[0]!,
    limit,
    out,
    now: opts.now ?? (() => new Date()),
    cases,
    skipped: { counts: {} },
    skippedByRepo: {},
    have: new Set(),
    log: opts.log ?? (() => {}),
    closedAfter: opts.closedAfter,
    keptBots: {},
  };
  persist(state);

  const scanCap = opts.scanCap ?? Math.max(limit * 8, 400);
  for (const repo of repos) await fillRepo(state, repo, scanCap);
  return persist(state);
}
