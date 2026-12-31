import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDataset,
  datasetPath,
  isBotAuthored,
  isDependencyBump,
  isDepReleaseBot,
  loadDataset,
  parseClosedAfter,
  parseIssueNode,
  parseRepoList,
  pickStratified,
  selectMergedCloser,
  type CandidateIssue,
  type ClosingPr,
  type DatasetFile,
} from "../eval/dataset.ts";
import type { GitHub } from "../eval/github.ts";

const pr = (o: Partial<ClosingPr> & { number: number }): ClosingPr => ({
  merged: true,
  title: "fix: something",
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  authorLogin: "alice",
  authorType: "User",
  closingIssueCount: 1,
  repository: "carbon-design-system/carbon",
  ...o,
});

const issue = (o: Partial<CandidateIssue> & { number: number; closers: ClosingPr[] }): CandidateIssue => ({
  title: "t",
  body: "b",
  labels: [],
  createdAt: "2026-01-01T00:00:00Z",
  closedAt: "2026-02-01T00:00:00Z",
  repo: "carbon-design-system/carbon",
  ...o,
});

test("parseIssueNode reads GraphQL closers and treats a missing body as empty", () => {
  const parsed = parseIssueNode({
    number: 7,
    title: "Bug",
    body: null,
    createdAt: "2026-01-01T00:00:00Z",
    closedAt: "2026-01-02T00:00:00Z",
    labels: { nodes: [{ name: "bug" }] },
    closedByPullRequestsReferences: {
      nodes: [
        {
          number: 9,
          merged: true,
          title: "fix: bug",
          additions: 3,
          deletions: 1,
          changedFiles: 1,
          author: { login: "bob", __typename: "User" },
          closingIssuesReferences: { totalCount: 1 },
          repository: { nameWithOwner: "carbon-design-system/carbon" },
        },
      ],
    },
  });
  assert.equal(parsed?.body, "");
  assert.deepEqual(parsed?.labels, ["bug"]);
  assert.equal(parsed?.closers[0]?.number, 9);
});

test("linking keeps the single merged closer and ignores an unmerged sibling", () => {
  const sel = selectMergedCloser(
    issue({
      number: 1,
      closers: [pr({ number: 10, merged: false }), pr({ number: 11, merged: true })],
    }),
  );
  assert.ok(!("skip" in sel) && sel.pr.number === 11);
});

test("linking skips no merged PR, two merged PRs, multi-issue PRs, and dependency bumps", () => {
  assert.deepEqual(selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, merged: false })] })), { skip: "noMergedPr" });
  assert.deepEqual(selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1 }), pr({ number: 2 })] })), { skip: "multipleMergedPrs" });
  assert.deepEqual(selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, closingIssueCount: 2 })] })), { skip: "multiIssuePr" });
  assert.deepEqual(
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 10031, repository: "carbon-design-system/ibm-products" })] })),
    { skip: "crossRepoPr" },
  );
  assert.deepEqual(
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, title: "chore(deps): bump axios from 1.0.0 to 1.0.1", authorLogin: "alice" })] })),
    { skip: "dependencyBump" },
  );
  assert.equal(isDependencyBump(pr({ number: 1, title: "fix: typo" })), false);
});

test("dependency and release bot logins skip as depReleaseBot; agent and human authors stay", () => {
  assert.deepEqual(
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, authorLogin: "dependabot[bot]", authorType: "Bot" })] })),
    { skip: "depReleaseBot" },
  );
  assert.deepEqual(
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, authorLogin: "renovate[bot]", authorType: "Bot" })] })),
    { skip: "depReleaseBot" },
  );
  assert.deepEqual(
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, authorLogin: "dependabot", authorType: "Bot" })] })),
    { skip: "depReleaseBot" },
  );
  assert.deepEqual(
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, authorLogin: "renovate", authorType: "Bot" })] })),
    { skip: "depReleaseBot" },
  );
  assert.equal(isDepReleaseBot(pr({ number: 1, authorLogin: "copilot-swe-agent[bot]", authorType: "Bot" })), false);
  assert.equal(isDepReleaseBot(pr({ number: 1, authorLogin: "copilot-swe-agent", authorType: "Bot" })), false);
  assert.equal(isDepReleaseBot(pr({ number: 1, authorLogin: "github-actions", authorType: "Bot" })), true);
  const copilot = selectMergedCloser(
    issue({ number: 1, closers: [pr({ number: 1, authorLogin: "copilot-swe-agent[bot]", authorType: "Bot" })] }),
  );
  assert.ok(!("skip" in copilot) && copilot.pr.authorLogin === "copilot-swe-agent[bot]");
  const human = selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, authorLogin: "alice", authorType: "User" })] }));
  assert.ok(!("skip" in human) && human.pr.authorLogin === "alice");
});

test("stratified pick round-robins line-size buckets instead of taking only the newest", () => {
  const eligible = [
    { issue: issue({ number: 1, closers: [], closedAt: "2026-06-01T00:00:00Z" }), pr: pr({ number: 1, additions: 5, deletions: 0 }), bucket: "<30" },
    { issue: issue({ number: 2, closers: [], closedAt: "2026-05-01T00:00:00Z" }), pr: pr({ number: 2, additions: 5, deletions: 0 }), bucket: "<30" },
    { issue: issue({ number: 3, closers: [], closedAt: "2026-06-02T00:00:00Z" }), pr: pr({ number: 3, additions: 1500, deletions: 0 }), bucket: "1000+" },
    { issue: issue({ number: 4, closers: [], closedAt: "2026-04-01T00:00:00Z" }), pr: pr({ number: 4, additions: 1500, deletions: 0 }), bucket: "1000+" },
  ];
  const picked = pickStratified(eligible, { "<30": 1, "30-199": 0, "200-999": 0, "1000+": 1 }, new Set());
  assert.deepEqual(picked.map((p) => p.issue.number).sort((a, b) => a - b), [1, 3]);
});

function stubGh(issues: unknown[], filesByPr: Record<number, { filename: string; additions: number; deletions: number; status: string }[]>): GitHub {
  return {
    graphql: async (query: string) => {
      const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues };
      if (query.includes("search(")) return { search: page };
      return { repository: { issues: page } };
    },
    restPages: async (path: string) => {
      const n = Number(/pulls\/(\d+)\/files/.exec(path)?.[1]);
      return filesByPr[n] ?? [];
    },
  } as unknown as GitHub;
}

interface GqlIssueSeed {
  n: number;
  prNumber: number;
  closedAt: string;
  additions: number;
  repo?: string;
  authorLogin?: string;
  authorType?: string;
}

const gqlIssue = (seed: GqlIssueSeed) => ({
  number: seed.n,
  title: `Issue ${seed.n}`,
  body: `Body ${seed.n}`,
  createdAt: "2026-01-01T00:00:00Z",
  closedAt: seed.closedAt,
  labels: { nodes: [] },
  closedByPullRequestsReferences: {
    nodes: [
      {
        number: seed.prNumber,
        merged: true,
        title: `fix: ${seed.n}`,
        additions: seed.additions,
        deletions: 0,
        changedFiles: 1,
        author: { login: seed.authorLogin ?? "alice", __typename: seed.authorType ?? "User" },
        closingIssuesReferences: { totalCount: 1 },
        repository: { nameWithOwner: seed.repo ?? "carbon-design-system/carbon" },
      },
    ],
  },
});

interface RepoPack {
  issues: unknown[];
  filesByPr: Record<number, { filename: string; additions: number; deletions: number; status: string }[]>;
}

function repoOfQuery(query: string, variables: Record<string, unknown>): string {
  if (!query.includes("search(")) return `${variables.owner}/${variables.name}`;
  const m = /repo:(\S+)/.exec(String(variables.q ?? ""));
  if (!m) throw new Error("search query missing repo");
  return m[1]!;
}

function packOf(byRepo: Record<string, RepoPack>, repo: string): RepoPack {
  const pack = byRepo[repo];
  if (!pack) throw new Error(`repository ${repo} not found`);
  return pack;
}

function filesOfPath(byRepo: Record<string, RepoPack>, path: string): { filename: string; additions: number; deletions: number; status: string }[] {
  const m = /^repos\/(.+)\/pulls\/(\d+)\/files/.exec(path);
  if (!m) return [];
  return packOf(byRepo, m[1]!).filesByPr[Number(m[2])] ?? [];
}

function stubGhRepos(byRepo: Record<string, RepoPack>): GitHub {
  return {
    graphql: async (query: string, variables: Record<string, unknown> = {}) => {
      const pack = packOf(byRepo, repoOfQuery(query, variables));
      const page = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: pack.issues };
      if (query.includes("search(")) return { search: page };
      return { repository: { issues: page } };
    },
    restPages: async (path: string) => filesOfPath(byRepo, path),
  } as unknown as GitHub;
}

test("buildDataset writes linked cases, skips mass renames, and resumes without refetching saved issues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T00:00:00Z", additions: 10 }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-02T00:00:00Z", additions: 40 }),
    gqlIssue({ n: 3, prNumber: 103, closedAt: "2026-03-03T00:00:00Z", additions: 400 }),
    gqlIssue({ n: 4, prNumber: 104, closedAt: "2026-03-04T00:00:00Z", additions: 2000 }),
    gqlIssue({ n: 5, prNumber: 105, closedAt: "2026-03-05T00:00:00Z", additions: 12 }),
  ];
  const filesByPr: Record<number, { filename: string; additions: number; deletions: number; status: string }[]> = {
    101: [{ filename: "packages/react/src/a.ts", additions: 10, deletions: 0, status: "modified" }],
    102: [{ filename: "packages/react/src/b.ts", additions: 40, deletions: 0, status: "modified" }],
    103: [{ filename: "packages/styles/src/c.ts", additions: 400, deletions: 0, status: "modified" }],
    104: [{ filename: "packages/react/src/d.ts", additions: 2000, deletions: 0, status: "modified" }],
    105: Array.from({ length: 8 }, (_, i) => ({ filename: `old/f${i}.ts`, additions: 1, deletions: 1, status: "renamed" })),
  };

  const first = await buildDataset(stubGh(issues, filesByPr), { repo: "carbon-design-system/carbon", limit: 4, out, scanCap: 20 });
  assert.equal(first.cases.length, 4);
  assert.equal(first.closedAfter, undefined);
  assert.equal(first.skipped.tooOld, undefined);
  assert.ok(first.cases.every((c) => c.repo === "carbon-design-system/carbon"));
  assert.ok(first.cases.every((c) => c.prNumber !== 105));
  assert.ok((first.skipped.massRename ?? 0) >= 1);
  assert.ok(first.cases.some((c) => c.topLevelDirs.includes("packages/react")));

  let fileFetches = 0;
  const resumeGh = stubGh(issues, filesByPr);
  const orig = resumeGh.restPages.bind(resumeGh);
  resumeGh.restPages = (async (path: string) => {
    fileFetches++;
    return orig(path);
  }) as GitHub["restPages"];

  const second = await buildDataset(resumeGh, { repo: "carbon-design-system/carbon", limit: 4, out, scanCap: 20 });
  assert.equal(second.cases.length, 4);
  assert.equal(fileFetches, 0);
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as DatasetFile;
  assert.deepEqual(
    onDisk.cases.map((c) => c.issueNumber).sort((a, b) => a - b),
    first.cases.map((c) => c.issueNumber).sort((a, b) => a - b),
  );
});

test("a files fetch failure is counted and later cases still land in the dataset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T00:00:00Z", additions: 10 }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-02T00:00:00Z", additions: 40 }),
  ];
  const gh = stubGh(issues, {
    102: [{ filename: "packages/react/src/b.ts", additions: 40, deletions: 0, status: "modified" }],
  });
  gh.restPages = (async (path: string) => {
    if (path.includes("/pulls/101/")) throw new Error("GitHub 404 pulls/101/files");
    return [{ filename: "packages/react/src/b.ts", additions: 40, deletions: 0, status: "modified" }];
  }) as GitHub["restPages"];
  const data = await buildDataset(gh, { repo: "carbon-design-system/carbon", limit: 2, out, scanCap: 10 });
  assert.equal(data.skipped.fetchError, 1);
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0]?.issueNumber, 2);
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as DatasetFile;
  assert.equal(onDisk.cases.length, 1);
});

const legacyCase = {
  issueNumber: 1,
  title: "Issue 1 title",
  body: "Issue 1 title body text",
  labels: [],
  createdAt: "2026-01-01T00:00:00Z",
  closedAt: "2026-01-02T00:00:00Z",
  prNumber: 101,
  filesTouched: 2,
  changedLines: 40,
  filesTouchedExcludingLockfilesSnapshots: 2,
  changedLinesExcludingLockfilesSnapshots: 40,
  changedPaths: ["src/a.ts"],
  topLevelDirs: ["src"],
  mostlyTestsDocsSnapshots: false,
};

function writeDataset(name: string, body: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const path = join(dir, name);
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
  return path;
}

test("a freshly built case records the repo being built", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T00:00:00Z", additions: 10 })];
  const filesByPr = {
    101: [{ filename: "packages/react/src/a.ts", additions: 10, deletions: 0, status: "modified" }],
  };
  const data = await buildDataset(stubGh(issues, filesByPr), { repo: "carbon-design-system/carbon", limit: 1, out, scanCap: 10 });
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0]?.repo, "carbon-design-system/carbon");
  assert.equal(data.cases[0]?.issueNumber, 1);
  assert.equal(data.skipped.tooOld, undefined);
  assert.equal(data.closedAfter, undefined);
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as DatasetFile;
  assert.equal(onDisk.cases[0]?.repo, "carbon-design-system/carbon");
});

test("a legacy dataset whose cases omit repo loads with the file-level repo", () => {
  const path = writeDataset("legacy.json", {
    repo: "stub/local",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 2,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [legacyCase, { ...legacyCase, issueNumber: 2, prNumber: 102 }],
  });
  const data = loadDataset(datasetPath(path));
  assert.ok(data);
  assert.equal(data.cases.length, 2);
  assert.ok(data.cases.every((c) => c.repo === "stub/local"));
});

test("the verify-skill mini fixture still loads as a legacy dataset", () => {
  const data = loadDataset(datasetPath(".claude/skills/verify-model-router/fixtures/mini.dataset.json"));
  assert.ok(data);
  assert.equal(data.repo, "stub/local");
  assert.ok(data.cases.length > 0);
  assert.ok(data.cases.every((c) => c.repo === data.repo));
});

test("closed-after skips issues closed before the cutoff and keeps the cutoff day", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T23:59:59Z", additions: 10 }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-02T00:00:00Z", additions: 40 }),
  ];
  const filesByPr = {
    101: [{ filename: "packages/react/src/a.ts", additions: 10, deletions: 0, status: "modified" }],
    102: [{ filename: "packages/react/src/b.ts", additions: 40, deletions: 0, status: "modified" }],
  };
  const data = await buildDataset(stubGh(issues, filesByPr), {
    repo: "carbon-design-system/carbon",
    limit: 2,
    out,
    scanCap: 10,
    closedAfter: parseClosedAfter("2026-03-02"),
  });
  assert.equal(data.skipped.tooOld, 1);
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0]?.issueNumber, 2);
  assert.equal(data.closedAfter, "2026-03-02");
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as DatasetFile;
  assert.equal(onDisk.closedAfter, "2026-03-02");
});

test("a bad closed-after date is rejected", () => {
  assert.throws(() => parseClosedAfter("2026-13-01"), /--closed-after must be YYYY-MM-DD/);
  assert.throws(() => parseClosedAfter("2026-02-31"), /--closed-after must be YYYY-MM-DD/);
  assert.throws(() => parseClosedAfter("March 2"), /--closed-after must be YYYY-MM-DD/);
  const cli = spawnSync(process.execPath, ["eval/build-dataset.ts", "--closed-after", "2026-13-01", "--out", join(tmpdir(), "nope.json")], {
    encoding: "utf8",
  });
  assert.equal(cli.status, 2);
  assert.equal(cli.stderr.trim(), "error: --closed-after must be YYYY-MM-DD");
});

test("a dataset file without closedAfter still loads", () => {
  const path = writeDataset("no-cutoff.json", {
    repo: "stub/local",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [{ ...legacyCase, repo: "stub/local" }],
  });
  const data = loadDataset(datasetPath(path));
  assert.ok(data);
  assert.equal(data.closedAfter, undefined);
  assert.equal(data.cases.length, 1);
});

function resumeFile(closedAfter?: string): { out: string; before: Buffer } {
  const body: Record<string, unknown> = {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    filters: ["docsOrTestsOnly", "depReleaseBot", "botAuthored"],
    cases: [{ ...legacyCase, repo: "carbon-design-system/carbon" }],
  };
  if (closedAfter) body.closedAfter = closedAfter;
  const out = writeDataset("resume.json", body);
  return { out, before: readFileSync(out) };
}

function runBuildCli(args: string[]) {
  return spawnSync(process.execPath, ["eval/build-dataset.ts", ...args], { encoding: "utf8" });
}

test("an existing file without a cutoff plus --closed-after exits 2 and leaves the file unchanged", () => {
  const { out, before } = resumeFile();
  const cli = runBuildCli(["--repo", "carbon-design-system/carbon", "--limit", "1", "--out", out, "--closed-after", "2026-10-01"]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset closedAfter is none, this run is 2026-10-01/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.equal(cli.stderr.trim().split("\n").length, 1);
  assert.deepEqual(readFileSync(out), before);
});

test("an existing file with a different cutoff exits 2", () => {
  const { out, before } = resumeFile("2026-09-01");
  const cli = runBuildCli(["--repo", "carbon-design-system/carbon", "--limit", "1", "--out", out, "--closed-after", "2026-10-01"]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset closedAfter is 2026-09-01, this run is 2026-10-01/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.deepEqual(readFileSync(out), before);
});

test("a matching cutoff resumes the existing file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-02T00:00:00Z", additions: 40 })];
  const filesByPr = {
    102: [{ filename: "packages/react/src/b.ts", additions: 40, deletions: 0, status: "modified" }],
  };
  const first = await buildDataset(stubGh(issues, filesByPr), {
    repo: "carbon-design-system/carbon",
    limit: 1,
    out,
    scanCap: 10,
    closedAfter: parseClosedAfter("2026-03-02"),
  });
  assert.equal(first.cases.length, 1);
  assert.equal(first.closedAfter, "2026-03-02");

  let fileFetches = 0;
  const resumeGh = stubGh(issues, filesByPr);
  const orig = resumeGh.restPages.bind(resumeGh);
  resumeGh.restPages = (async (path: string) => {
    fileFetches++;
    return orig(path);
  }) as GitHub["restPages"];
  const second = await buildDataset(resumeGh, {
    repo: "carbon-design-system/carbon",
    limit: 1,
    out,
    scanCap: 10,
    closedAfter: parseClosedAfter("2026-03-02"),
  });
  assert.equal(second.cases.length, 1);
  assert.equal(second.cases[0]?.issueNumber, 2);
  assert.equal(second.closedAfter, "2026-03-02");
  assert.equal(fileFetches, 0);
});

test("an existing file with a cutoff, rebuilt without the flag, exits 2", () => {
  const { out, before } = resumeFile("2026-10-01");
  const cli = runBuildCli(["--repo", "carbon-design-system/carbon", "--limit", "1", "--out", out]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset closedAfter is 2026-10-01, this run is none/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.deepEqual(readFileSync(out), before);
});

test("a dataset with no usable repo fails", () => {
  const missing = writeDataset("missing-repo.json", {
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [legacyCase],
  });
  assert.throws(() => loadDataset(datasetPath(missing)), /repo must be owner\/name/);

  const malformed = writeDataset("malformed-repo.json", {
    repo: "not-a-repo",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [legacyCase],
  });
  assert.throws(() => loadDataset(datasetPath(malformed)), /repo must be owner\/name, got not-a-repo/);
});

const fileA = { filename: "src/a.ts", additions: 10, deletions: 0, status: "modified" };
const fileB = { filename: "src/b.ts", additions: 40, deletions: 0, status: "modified" };
const fileC = { filename: "src/c.ts", additions: 400, deletions: 0, status: "modified" };

function twoRepoPacks(): Record<string, RepoPack> {
  return {
    "mui/material-ui": {
      issues: [
        gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T00:00:00Z", additions: 10, repo: "mui/material-ui" }),
        gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-02T00:00:00Z", additions: 40, repo: "mui/material-ui" }),
        gqlIssue({ n: 3, prNumber: 103, closedAt: "2026-03-03T00:00:00Z", additions: 400, repo: "mui/material-ui" }),
      ],
      filesByPr: { 101: [fileA], 102: [fileB], 103: [fileC] },
    },
    "pydantic/pydantic": {
      issues: [
        gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T00:00:00Z", additions: 10, repo: "pydantic/pydantic" }),
        gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-02T00:00:00Z", additions: 40, repo: "pydantic/pydantic" }),
        gqlIssue({ n: 3, prNumber: 103, closedAt: "2026-03-03T00:00:00Z", additions: 400, repo: "pydantic/pydantic" }),
      ],
      filesByPr: { 101: [fileA], 102: [fileB], 103: [fileC] },
    },
  };
}

test("two stubbed repos that both have issue #1 merge into one file with both cases kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "multi.json");
  const data = await buildDataset(stubGhRepos(twoRepoPacks()), {
    repos: ["mui/material-ui", "pydantic/pydantic"],
    limit: 1,
    out,
    scanCap: 10,
  });
  assert.equal(data.cases.length, 2);
  assert.deepEqual(
    data.cases.map((c) => `${c.repo}#${c.issueNumber}`).sort(),
    ["mui/material-ui#1", "pydantic/pydantic#1"],
  );
  assert.deepEqual(data.repos, ["mui/material-ui", "pydantic/pydantic"]);
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as DatasetFile & { repo?: string };
  assert.deepEqual(onDisk.repos, ["mui/material-ui", "pydantic/pydantic"]);
  assert.equal(onDisk.repo, undefined);
  assert.equal(onDisk.cases.length, 2);
  assert.ok(onDisk.cases.every((c) => c.repo === "mui/material-ui" || c.repo === "pydantic/pydantic"));
});

test("--limit applies per repo, not as a total across repos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "multi.json");
  const data = await buildDataset(stubGhRepos(twoRepoPacks()), {
    repos: ["mui/material-ui", "pydantic/pydantic"],
    limit: 2,
    out,
    scanCap: 10,
  });
  assert.equal(data.cases.length, 4);
  assert.equal(data.cases.filter((c) => c.repo === "mui/material-ui").length, 2);
  assert.equal(data.cases.filter((c) => c.repo === "pydantic/pydantic").length, 2);
});

test("a single-repo build still writes the file-level repo and omits repos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-01T00:00:00Z", additions: 10 })];
  const filesByPr = { 101: [fileA] };
  const data = await buildDataset(stubGh(issues, filesByPr), { repo: "carbon-design-system/carbon", limit: 1, out, scanCap: 10 });
  assert.equal(data.repo, "carbon-design-system/carbon");
  assert.equal(data.repos, undefined);
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
  assert.equal(onDisk.repo, "carbon-design-system/carbon");
  assert.equal("repos" in onDisk, false);
  assert.equal("skippedByRepo" in onDisk, false);
});

test("a multi-repo file loads without inheriting a file-level repo onto cases", () => {
  const path = writeDataset("multi.json", {
    repos: ["mui/material-ui", "pydantic/pydantic"],
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [
      { ...legacyCase, repo: "mui/material-ui" },
      { ...legacyCase, repo: "pydantic/pydantic" },
    ],
  });
  const data = loadDataset(datasetPath(path));
  assert.ok(data);
  assert.deepEqual(data.repos, ["mui/material-ui", "pydantic/pydantic"]);
  assert.equal(data.cases[0]?.repo, "mui/material-ui");
  assert.equal(data.cases[1]?.repo, "pydantic/pydantic");
});

test("a multi-repo file whose case omits repo fails instead of inheriting", () => {
  const path = writeDataset("multi-missing-repo.json", {
    repos: ["mui/material-ui", "pydantic/pydantic"],
    repo: "mui/material-ui",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [legacyCase],
  });
  assert.throws(() => loadDataset(datasetPath(path)), /multi-repo case must record repo/);
});

test("duplicate --repo values are deduped and keep first-seen order", () => {
  assert.deepEqual(parseRepoList(["mui/material-ui", "pydantic/pydantic", "mui/material-ui"]), [
    "mui/material-ui",
    "pydantic/pydantic",
  ]);
});

test("an invalid --repo exits 2", () => {
  const cli = runBuildCli(["--repo", "not-a-repo", "--out", join(tmpdir(), "nope.json")]);
  assert.equal(cli.status, 2);
  assert.equal(cli.stderr.trim(), "error: --repo must be owner/name");
});

test("an existing file whose repo set differs exits 2 and leaves the file unchanged", () => {
  const { out, before } = resumeFile();
  const cli = runBuildCli(["--repo", "mui/material-ui", "--repo", "pydantic/pydantic", "--limit", "1", "--out", out]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset repos are carbon-design-system\/carbon/);
  assert.match(cli.stderr, /this run is mui\/material-ui, pydantic\/pydantic/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.equal(cli.stderr.trim().split("\n").length, 1);
  assert.deepEqual(readFileSync(out), before);
});

test("a matching repo set and closedAfter resumes a multi-repo file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "multi.json");
  const first = await buildDataset(stubGhRepos(twoRepoPacks()), {
    repos: ["mui/material-ui", "pydantic/pydantic"],
    limit: 1,
    out,
    scanCap: 10,
    closedAfter: parseClosedAfter("2026-03-01"),
  });
  assert.equal(first.cases.length, 2);

  let fileFetches = 0;
  const resumeGh = stubGhRepos(twoRepoPacks());
  const orig = resumeGh.restPages.bind(resumeGh);
  resumeGh.restPages = (async (path: string) => {
    fileFetches++;
    return orig(path);
  }) as GitHub["restPages"];
  const second = await buildDataset(resumeGh, {
    repos: ["pydantic/pydantic", "mui/material-ui"],
    limit: 1,
    out,
    scanCap: 10,
    closedAfter: parseClosedAfter("2026-03-01"),
  });
  assert.equal(second.cases.length, 2);
  assert.equal(fileFetches, 0);
  assert.deepEqual(
    second.cases.map((c) => `${c.repo}#${c.issueNumber}`).sort(),
    ["mui/material-ui#1", "pydantic/pydantic#1"],
  );
});

const docsHeavyFiles = [
  { filename: "docs/a.md", additions: 10, deletions: 0, status: "modified" },
  { filename: "docs/b.md", additions: 10, deletions: 0, status: "modified" },
  { filename: "docs/c.md", additions: 10, deletions: 0, status: "modified" },
  { filename: "src/a.ts", additions: 10, deletions: 0, status: "modified" },
];

const sourcePlusLongerTest = [
  { filename: "src/fix.ts", additions: 2, deletions: 0, status: "modified" },
  { filename: "src/fix.test.ts", additions: 10, deletions: 0, status: "modified" },
];

test("a source fix with a longer test file is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-02T00:00:00Z", additions: 12 })];
  const data = await buildDataset(stubGh(issues, { 101: sourcePlusLongerTest }), {
    repo: "carbon-design-system/carbon",
    limit: 1,
    out,
    scanCap: 10,
  });
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0]?.issueNumber, 1);
  assert.equal(data.cases[0]?.mostlyTestsDocsSnapshots, false);
  assert.equal(data.skipped.docsOrTestsOnly, undefined);
});

test("a 70% docs closing PR is skipped as docsOrTestsOnly and a code PR is kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-02T00:00:00Z", additions: 100 }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-01T00:00:00Z", additions: 40 }),
  ];
  const filesByPr = {
    101: docsHeavyFiles,
    102: [fileB],
  };
  const data = await buildDataset(stubGh(issues, filesByPr), {
    repo: "carbon-design-system/carbon",
    limit: 2,
    out,
    scanCap: 10,
  });
  assert.equal(data.skipped.docsOrTestsOnly, 1);
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0]?.issueNumber, 2);
  assert.equal(data.cases[0]?.mostlyTestsDocsSnapshots, false);
  assert.ok(data.cases.every((c) => c.mostlyTestsDocsSnapshots === false));
  assert.deepEqual(data.filters, ["docsOrTestsOnly", "depReleaseBot", "botAuthored"]);
  const onDisk = JSON.parse(readFileSync(out, "utf8")) as DatasetFile;
  assert.equal(onDisk.skipped.docsOrTestsOnly, 1);
  assert.deepEqual(onDisk.filters, ["docsOrTestsOnly", "depReleaseBot", "botAuthored"]);
});

test("the per-repo limit keeps filling after a docsOrTestsOnly skip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "multi.json");
  const packs = twoRepoPacks();
  packs["mui/material-ui"]!.issues.unshift(
    gqlIssue({ n: 9, prNumber: 109, closedAt: "2026-03-09T00:00:00Z", additions: 100, repo: "mui/material-ui" }),
  );
  packs["mui/material-ui"]!.filesByPr[109] = docsHeavyFiles;
  packs["pydantic/pydantic"]!.issues.unshift(
    gqlIssue({ n: 9, prNumber: 109, closedAt: "2026-03-09T00:00:00Z", additions: 100, repo: "pydantic/pydantic" }),
  );
  packs["pydantic/pydantic"]!.filesByPr[109] = docsHeavyFiles;
  const data = await buildDataset(stubGhRepos(packs), {
    repos: ["mui/material-ui", "pydantic/pydantic"],
    limit: 2,
    out,
    scanCap: 10,
  });
  assert.equal(data.cases.filter((c) => c.repo === "mui/material-ui").length, 2);
  assert.equal(data.cases.filter((c) => c.repo === "pydantic/pydantic").length, 2);
  assert.equal(data.skippedByRepo?.["mui/material-ui"]?.docsOrTestsOnly, 1);
  assert.equal(data.skippedByRepo?.["pydantic/pydantic"]?.docsOrTestsOnly, 1);
  assert.equal(data.skipped.docsOrTestsOnly, 2);
  assert.ok(data.cases.every((c) => c.mostlyTestsDocsSnapshots === false));
  assert.ok(!data.cases.some((c) => c.issueNumber === 9));
});

test("an existing file without filters exits 2 and leaves the file unchanged", () => {
  const out = writeDataset("no-filters-resume.json", {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [{ ...legacyCase, repo: "carbon-design-system/carbon" }],
  });
  const before = readFileSync(out);
  const cli = runBuildCli(["--repo", "carbon-design-system/carbon", "--limit", "1", "--out", out]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset filters are none, this run is botAuthored, depReleaseBot, docsOrTestsOnly/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.equal(cli.stderr.trim().split("\n").length, 1);
  assert.deepEqual(readFileSync(out), before);
});

test("an old file without filters still loads", () => {
  const path = writeDataset("no-filters.json", {
    repo: "stub/local",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [{ ...legacyCase, repo: "stub/local" }],
  });
  const data = loadDataset(datasetPath(path));
  assert.ok(data);
  assert.equal(data.filters, undefined);
  assert.equal(data.cases.length, 1);
});

test("dependabot and renovate closing PRs are skipped as depReleaseBot; agent and human PRs are kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-04T00:00:00Z", additions: 10, authorLogin: "dependabot", authorType: "Bot" }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-03T00:00:00Z", additions: 40, authorLogin: "renovate", authorType: "Bot" }),
    gqlIssue({
      n: 3,
      prNumber: 103,
      closedAt: "2026-03-02T00:00:00Z",
      additions: 400,
      authorLogin: "copilot-swe-agent",
      authorType: "Bot",
    }),
    gqlIssue({ n: 4, prNumber: 104, closedAt: "2026-03-01T00:00:00Z", additions: 2000, authorLogin: "alice", authorType: "User" }),
  ];
  const filesByPr = {
    101: [fileA],
    102: [fileB],
    103: [fileC],
    104: [{ filename: "src/d.ts", additions: 2000, deletions: 0, status: "modified" }],
  };
  const logs: string[] = [];
  const data = await buildDataset(stubGh(issues, filesByPr), {
    repo: "carbon-design-system/carbon",
    limit: 4,
    out,
    scanCap: 10,
    log: (msg) => logs.push(msg),
  });
  assert.equal(data.skipped.depReleaseBot, 2);
  assert.equal(data.cases.length, 2);
  assert.deepEqual(
    data.cases.map((c) => c.issueNumber).sort((a, b) => a - b),
    [3, 4],
  );
  assert.deepEqual(data.filters, ["docsOrTestsOnly", "depReleaseBot", "botAuthored"]);
  assert.ok(logs.some((line) => line === "kept bot authors carbon-design-system/carbon: copilot-swe-agent=1"));
  const raw = readFileSync(out, "utf8");
  assert.equal(raw.includes("dependabot"), false);
  assert.equal(raw.includes("renovate"), false);
  assert.equal(raw.includes("copilot-swe-agent"), false);
  assert.equal(raw.includes("alice"), false);
  assert.equal(raw.includes("authorLogin"), false);
  assert.equal(raw.includes("authorType"), false);
  assert.equal(raw.includes("__typename"), false);
  const onDisk = JSON.parse(raw) as DatasetFile;
  assert.equal(onDisk.skipped.depReleaseBot, 2);
  assert.ok(onDisk.cases.every((c) => !("authorLogin" in c) && !("authorType" in c)));
});

test("resuming a file with only docsOrTestsOnly in filters exits 2 and leaves the file unchanged", () => {
  const out = writeDataset("docs-only-filters.json", {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    filters: ["docsOrTestsOnly"],
    cases: [{ ...legacyCase, repo: "carbon-design-system/carbon" }],
  });
  const before = readFileSync(out);
  const cli = runBuildCli(["--repo", "carbon-design-system/carbon", "--limit", "1", "--out", out]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset filters are docsOrTestsOnly, this run is botAuthored, depReleaseBot, docsOrTestsOnly/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.equal(cli.stderr.trim().split("\n").length, 1);
  assert.deepEqual(readFileSync(out), before);
});

test("isBotAuthored is true for Bot typename or a [bot] login, and false for a human", () => {
  assert.equal(isBotAuthored(pr({ number: 1, authorLogin: "sveltebot-app", authorType: "Bot" })), true);
  assert.equal(isBotAuthored(pr({ number: 1, authorLogin: "copilot-swe-agent[bot]", authorType: "User" })), true);
  assert.equal(isBotAuthored(pr({ number: 1, authorLogin: "alice", authorType: "User" })), false);
});

test("a bot-typed agent author records botAuthored true and a human records false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({
      n: 1,
      prNumber: 101,
      closedAt: "2026-03-02T00:00:00Z",
      additions: 10,
      authorLogin: "sveltebot-app",
      authorType: "Bot",
    }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-01T00:00:00Z", additions: 40, authorLogin: "alice", authorType: "User" }),
  ];
  const data = await buildDataset(stubGh(issues, { 101: [fileA], 102: [fileB] }), {
    repo: "carbon-design-system/carbon",
    limit: 2,
    out,
    scanCap: 10,
  });
  assert.equal(data.cases.length, 2);
  const bot = data.cases.find((c) => c.issueNumber === 1);
  const human = data.cases.find((c) => c.issueNumber === 2);
  assert.equal(bot?.botAuthored, true);
  assert.equal(human?.botAuthored, false);
  const raw = readFileSync(out, "utf8");
  assert.equal(raw.includes("sveltebot-app"), false);
  assert.equal(raw.includes("alice"), false);
  assert.equal(raw.includes("authorLogin"), false);
  assert.equal(raw.includes("authorType"), false);
  assert.equal(raw.includes("__typename"), false);
  const onDisk = JSON.parse(raw) as DatasetFile;
  assert.equal(onDisk.cases.find((c) => c.issueNumber === 1)?.botAuthored, true);
  assert.equal(onDisk.cases.find((c) => c.issueNumber === 2)?.botAuthored, false);
  assert.ok(onDisk.cases.every((c) => !("authorLogin" in c) && !("authorType" in c)));
});

test("dependabot is still skipped and is not written as a botAuthored case", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue({ n: 1, prNumber: 101, closedAt: "2026-03-02T00:00:00Z", additions: 10, authorLogin: "dependabot", authorType: "Bot" }),
    gqlIssue({ n: 2, prNumber: 102, closedAt: "2026-03-01T00:00:00Z", additions: 40, authorLogin: "alice", authorType: "User" }),
  ];
  const data = await buildDataset(stubGh(issues, { 101: [fileA], 102: [fileB] }), {
    repo: "carbon-design-system/carbon",
    limit: 2,
    out,
    scanCap: 10,
  });
  assert.equal(data.skipped.depReleaseBot, 1);
  assert.equal(data.cases.length, 1);
  assert.equal(data.cases[0]?.issueNumber, 2);
  assert.equal(data.cases[0]?.botAuthored, false);
  const raw = readFileSync(out, "utf8");
  assert.equal(raw.includes("dependabot"), false);
  assert.equal(raw.includes("alice"), false);
});

test("an old file without botAuthored loads with the field absent", () => {
  const path = writeDataset("no-bot-authored.json", {
    repo: "stub/local",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    cases: [{ ...legacyCase, repo: "stub/local" }],
  });
  const data = loadDataset(datasetPath(path));
  assert.ok(data);
  assert.equal(data.cases.length, 1);
  assert.equal("botAuthored" in data.cases[0]!, false);
  assert.equal(data.cases[0]?.botAuthored, undefined);
});

test("resume into an older file without botAuthored exits 2 and leaves the file unchanged", () => {
  const out = writeDataset("older-bot-authored.json", {
    repo: "carbon-design-system/carbon",
    builtAt: "2026-01-01T00:00:00Z",
    limit: 1,
    linking: "fixture",
    stratification: "fixture",
    skipped: {},
    filters: ["docsOrTestsOnly", "depReleaseBot"],
    cases: [{ ...legacyCase, repo: "carbon-design-system/carbon" }],
  });
  const before = readFileSync(out);
  const cli = runBuildCli(["--repo", "carbon-design-system/carbon", "--limit", "1", "--out", out]);
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /existing dataset filters are depReleaseBot, docsOrTestsOnly/);
  assert.match(cli.stderr, /this run is botAuthored, depReleaseBot, docsOrTestsOnly/);
  assert.match(cli.stderr, /pass a new --out path/);
  assert.equal(cli.stderr.trim().split("\n").length, 1);
  assert.deepEqual(readFileSync(out), before);
});
