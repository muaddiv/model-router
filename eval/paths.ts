// Path classifiers for PR diffs. Lockfile names match src/repo-stats.ts so calibration and repo stats agree.

export const LOCKFILE_RE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock)$/;

export const SNAPSHOT_RE = /(\.snap$)|((^|\/)__snapshots__\/)/i;

const TEST_RE = /(^|\/)(__tests__|tests?|spec)(\/|$)|(\.|-)(test|spec)\.[A-Za-z0-9]+$/i;
const DOC_RE = /(^|\/)docs?(\/|$)|(\.mdx?|\.rst)$/i;

export const isLockfile = (p: string): boolean => LOCKFILE_RE.test(p);
export const isSnapshot = (p: string): boolean => SNAPSHOT_RE.test(p);
export const isLockOrSnapshot = (p: string): boolean => isLockfile(p) || isSnapshot(p);
export const isTestPath = (p: string): boolean => TEST_RE.test(p);
export const isDocPath = (p: string): boolean => DOC_RE.test(p);
export const isChurnPath = (p: string): boolean => isLockOrSnapshot(p) || isTestPath(p) || isDocPath(p);

/** Carbon (and similar monorepos): packages/<name> is the package. Otherwise the first path segment. */
export function topLevelDir(path: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 1) return ".";
  if (parts[0] === "packages" && parts[1]) return `packages/${parts[1]}`;
  return parts[0] ?? path;
}

export function topLevelDirs(paths: string[]): string[] {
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

/** True when tests, docs, snapshots or lockfiles are at least 70% of files or of changed lines. */
export function mostlyTestsDocsSnapshots(files: FileChange[]): boolean {
  if (!files.length) return false;
  const churnFiles = files.filter((f) => isChurnPath(f.path)).length;
  const totalLines = files.reduce((s, f) => s + linesOf(f), 0);
  const churnLines = files.filter((f) => isChurnPath(f.path)).reduce((s, f) => s + linesOf(f), 0);
  return churnFiles / files.length >= 0.7 || (totalLines > 0 && churnLines / totalLines >= 0.7);
}

export function diffStats(files: FileChange[]): DiffStats {
  const kept = files.filter((f) => !isLockOrSnapshot(f.path));
  const paths = files.map((f) => f.path);
  return {
    filesTouched: files.length,
    changedLines: files.reduce((s, f) => s + linesOf(f), 0),
    filesTouchedExcludingLockfilesSnapshots: kept.length,
    changedLinesExcludingLockfilesSnapshots: kept.reduce((s, f) => s + linesOf(f), 0),
    changedPaths: paths,
    topLevelDirs: topLevelDirs(paths),
    mostlyTestsDocsSnapshots: mostlyTestsDocsSnapshots(files),
  };
}

/** Mass rename: at least 8 files and half or more of them have status "renamed". */
export function isMassRename(files: FileChange[]): boolean {
  if (files.length < 8) return false;
  const renamed = files.filter((f) => f.status === "renamed").length;
  return renamed / files.length >= 0.5;
}
