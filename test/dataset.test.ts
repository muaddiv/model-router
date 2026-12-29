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
  ...o,
});

const issue = (o: Partial<CandidateIssue> & { number: number; closers: ClosingPr[] }): CandidateIssue => ({
  title: "t",
  body: "b",
  labels: [],
  createdAt: "2026-01-01T00:00:00Z",
  closedAt: "2026-02-01T00:00:00Z",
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

const gqlIssue = (n: number, prNumber: number, closedAt: string, additions: number, extra: Record<string, unknown> = {}) => ({
  number: n,
  title: `Issue ${n}`,
  body: `Body ${n}`,
  createdAt: "2026-01-01T00:00:00Z",
  closedAt,
  labels: { nodes: [] },
  closedByPullRequestsReferences: {
    nodes: [
      {
        number: prNumber,
        merged: true,
        title: `fix: ${n}`,
        additions,
        deletions: 0,
        changedFiles: 1,
        author: { login: "alice" },
        closingIssuesReferences: { totalCount: 1 },
        ...extra,
      },
    ],
  },
});

test("buildDataset writes linked cases, skips mass renames, and resumes without refetching saved issues", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mr-data-"));
  const out = join(dir, "set.json");
  const issues = [
    gqlIssue(1, 101, "2026-03-01T00:00:00Z", 10),
    gqlIssue(2, 102, "2026-03-02T00:00:00Z", 40),
    gqlIssue(3, 103, "2026-03-03T00:00:00Z", 400),
    gqlIssue(4, 104, "2026-03-04T00:00:00Z", 2000),
    gqlIssue(5, 105, "2026-03-05T00:00:00Z", 12),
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
