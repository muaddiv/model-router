import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDataset,
  isDependencyBump,
  parseIssueNode,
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
          author: { login: "bob" },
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
    selectMergedCloser(issue({ number: 1, closers: [pr({ number: 1, title: "chore(deps): bump axios from 1.0.0 to 1.0.1", authorLogin: "dependabot[bot]" })] })),
    { skip: "dependencyBump" },
  );
  assert.equal(isDependencyBump(pr({ number: 1, title: "fix: typo" })), false);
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
    graphql: async () => ({
      repository: {
        issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues },
      },
    }),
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
        author: { login: "alice" },
        closingIssuesReferences: { totalCount: 1 },
        repository: { nameWithOwner: "carbon-design-system/carbon" },
      },
    ],
  },
});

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
