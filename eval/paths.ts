// Path classifiers for PR diffs. Lockfile names match src/repo-stats.ts so calibration and repo stats agree.

export interface RepoPath {
  value: string;
}

export const repoPath = (value: string): RepoPath => ({ value });

export const LOCKFILE_RE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock)$/;

export const SNAPSHOT_RE = /(\.snap$)|((^|\/)__snapshots__\/)/i;

const TEST_RE = /(^|\/)(__tests__|tests?|spec)(\/|$)|(\.|-)(test|spec)\.[A-Za-z0-9]+$/i;
const DOC_RE = /(^|\/)docs?(\/|$)|(\.mdx?|\.rst)$/i;

export const isLockfile = (p: RepoPath): boolean => LOCKFILE_RE.test(p.value);
export const isSnapshot = (p: RepoPath): boolean => SNAPSHOT_RE.test(p.value);
export const isLockOrSnapshot = (p: RepoPath): boolean => isLockfile(p) || isSnapshot(p);
export const isTestPath = (p: RepoPath): boolean => TEST_RE.test(p.value);
export const isDocPath = (p: RepoPath): boolean => DOC_RE.test(p.value);
export const isChurnPath = (p: RepoPath): boolean => isLockOrSnapshot(p) || isTestPath(p) || isDocPath(p);

/** Short generated-file list for calibration accuracy. Dataset `diffStats` still stores lockfile/snapshot exclusions only. */
export const MIN_JS_RE = /\.min\.js$/i;
export const SOURCE_MAP_RE = /\.map$/i;
export const DIST_DIR_RE = /(^|\/)dist\//;

export const isMinJs = (p: RepoPath): boolean => MIN_JS_RE.test(p.value);
export const isSourceMap = (p: RepoPath): boolean => SOURCE_MAP_RE.test(p.value);
export const isDistPath = (p: RepoPath): boolean => DIST_DIR_RE.test(p.value);
export const isGeneratedPath = (p: RepoPath): boolean => isMinJs(p) || isSourceMap(p) || isDistPath(p);

export interface AccuracyFilter {
  excludeTests: boolean;
}

/** Lockfiles, snapshots, and generated files. Tests drop only when `excludeTests` is set. */
export function isAccuracyExcluded(p: RepoPath, filter: AccuracyFilter): boolean {
  if (isLockOrSnapshot(p) || isGeneratedPath(p)) return true;
  return filter.excludeTests && isTestPath(p);
}

export function keepAccuracyPath(path: string, filter: AccuracyFilter): boolean {
  return !isAccuracyExcluded(repoPath(path), filter);
}

export function excludingFileCount(paths: string[], filter: AccuracyFilter): number {
  return paths.filter((path) => keepAccuracyPath(path, filter)).length;
}

/** Carbon (and similar monorepos): packages/<name> is the package. Otherwise the first path segment. */
export function topLevelDir(path: RepoPath): string {
  const parts = path.value.split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  if (parts[0] === "packages" && parts[1]) return `packages/${parts[1]}`;
  return parts[0] ?? path.value;
}

export function topLevelDirs(paths: RepoPath[]): string[] {
  return [...new Set(paths.map(topLevelDir))].sort((a, b) => a.localeCompare(b));
}

export interface FileChange {
  path: string;
  additions: number;
  deletions: number;
  status?: string;
}

export interface DiffStats {
  filesTouched: number;
  changedLines: number;
  filesTouchedExcludingLockfilesSnapshots: number;
  changedLinesExcludingLockfilesSnapshots: number;
  changedPaths: string[];
  topLevelDirs: string[];
  mostlyTestsDocsSnapshots: boolean;
}

const linesOf = (f: FileChange) => (Number(f.additions) || 0) + (Number(f.deletions) || 0);
const pathOf = (f: FileChange) => repoPath(f.path);

export interface ExcludingCounts {
  filesTouched: number;
  changedLines: number;
}

/** File and line counts after the accuracy exclusion. Needs per-file additions/deletions. */
export function excludingCounts(files: FileChange[], filter: AccuracyFilter): ExcludingCounts {
  const kept = files.filter((f) => keepAccuracyPath(f.path, filter));
  return {
    filesTouched: kept.length,
    changedLines: kept.reduce((s, f) => s + linesOf(f), 0),
  };
}

/** True when tests, docs, snapshots or lockfiles are at least 70% of changed files. Empty lists are false. */
export function mostlyTestsDocsSnapshots(files: FileChange[]): boolean {
  if (!files.length) return false;
  const churnFiles = files.filter((f) => isChurnPath(pathOf(f))).length;
  return churnFiles / files.length >= 0.7;
}

export function diffStats(files: FileChange[]): DiffStats {
  const kept = files.filter((f) => !isLockOrSnapshot(pathOf(f)));
  const paths = files.map((f) => f.path);
  return {
    filesTouched: files.length,
    changedLines: files.reduce((s, f) => s + linesOf(f), 0),
    filesTouchedExcludingLockfilesSnapshots: kept.length,
    changedLinesExcludingLockfilesSnapshots: kept.reduce((s, f) => s + linesOf(f), 0),
    changedPaths: paths,
    topLevelDirs: topLevelDirs(paths.map(repoPath)),
    mostlyTestsDocsSnapshots: mostlyTestsDocsSnapshots(files),
  };
}

/** Mass rename: at least 8 files and half or more of them have status "renamed". */
export function isMassRename(files: FileChange[]): boolean {
  if (files.length < 8) return false;
  const renamed = files.filter((f) => f.status === "renamed").length;
  return renamed / files.length >= 0.5;
}
