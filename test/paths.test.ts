import { test } from "node:test";
import assert from "node:assert/strict";
import { diffStats, isLockOrSnapshot, isMassRename, repoPath, topLevelDir, topLevelDirs } from "../eval/paths.ts";

test("lockfiles and snapshots are excluded from the filtered line and file counts", () => {
  const stats = diffStats([
    { path: "packages/react/src/Button.tsx", additions: 10, deletions: 2 },
    { path: "package-lock.json", additions: 400, deletions: 380 },
    { path: "packages/react/src/__snapshots__/Button.snap", additions: 50, deletions: 10 },
    { path: "yarn.lock", additions: 8, deletions: 1 },
  ]);
  assert.equal(stats.filesTouched, 4);
  assert.equal(stats.changedLines, 10 + 2 + 400 + 380 + 50 + 10 + 8 + 1);
  assert.equal(stats.filesTouchedExcludingLockfilesSnapshots, 1);
  assert.equal(stats.changedLinesExcludingLockfilesSnapshots, 12);
  assert.equal(isLockOrSnapshot(repoPath("foo/pnpm-lock.yaml")), true);
  assert.equal(isLockOrSnapshot(repoPath("src/app.ts")), false);
});

test("Carbon packages/<name> counts as the top-level package", () => {
  assert.equal(topLevelDir(repoPath("packages/react/src/Button.tsx")), "packages/react");
  assert.equal(topLevelDir(repoPath("packages/styles/scss/index.scss")), "packages/styles");
  assert.equal(topLevelDir(repoPath("docs/guides/install.md")), "docs");
  assert.equal(topLevelDir(repoPath("README.md")), ".");
  assert.equal(topLevelDir(repoPath("yarn.lock")), ".");
  assert.deepEqual(
    topLevelDirs(["packages/react/a.ts", "packages/react/b.ts", "packages/icons/c.ts", "docs/x.md", "yarn.lock"].map(repoPath)),
    [".", "docs", "packages/icons", "packages/react"],
  );
});

test("mostly tests/docs/snapshots when churn is at least 70% of files", () => {
  const stats = diffStats([
    { path: "packages/react/src/Button.test.tsx", additions: 4, deletions: 0 },
    { path: "docs/button.md", additions: 4, deletions: 0 },
    { path: "packages/react/src/__snapshots__/x.snap", additions: 4, deletions: 0 },
    { path: "packages/react/src/Button.tsx", additions: 1, deletions: 0 },
  ]);
  assert.equal(stats.mostlyTestsDocsSnapshots, true);
});

test("a source file plus a longer test file is not mostly tests/docs/snapshots", () => {
  const stats = diffStats([
    { path: "src/fix.ts", additions: 2, deletions: 0 },
    { path: "src/fix.test.ts", additions: 10, deletions: 0 },
  ]);
  assert.equal(stats.mostlyTestsDocsSnapshots, false);
});

test("an empty file list is not mostly tests/docs/snapshots", () => {
  assert.equal(diffStats([]).mostlyTestsDocsSnapshots, false);
});

test("mass rename needs at least 8 files and half renamed", () => {
  const renamed = (n: number, total: number) =>
    Array.from({ length: total }, (_, i) => ({ path: `f${i}.ts`, additions: 1, deletions: 1, status: i < n ? "renamed" : "modified" }));
  assert.equal(isMassRename(renamed(4, 8)), true);
  assert.equal(isMassRename(renamed(3, 8)), false);
  assert.equal(isMassRename(renamed(4, 7)), false);
});
