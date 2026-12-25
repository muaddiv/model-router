// Cheap repo size context for the judge, from git alone. No model tokens, no file reads of our own.
import { execFileSync } from "node:child_process";

export interface RepoStats {
  files: number;
  /** Lines in tracked text files, lockfiles and binary-looking files excluded. */
  lines: number;
  /** Number of package.json files. */
  packages: number;
  /** Top 3 file extensions by file count. */
  languages: string[];
}

/** Runs git with `args`, returns stdout, throws on failure or after `timeoutMs`. */
export type GitExec = (args: string[], timeoutMs: number) => string;

const BUDGET_MS = 5000;
const LOCKFILE_RE = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock)$/;

export const gitExec: GitExec = (args, timeoutMs) =>
  execFileSync("git", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

const extOf = (p: string) => /\.([A-Za-z0-9]+)$/.exec(p)?.[1]?.toLowerCase();

function topLanguages(paths: string[]): string[] {
  const counts = new Map<string, number>();
  for (const p of paths) {
    const e = extOf(p);
    if (e) counts.set(e, (counts.get(e) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([e]) => e);
}

/** `git grep -I -c -z ''` prints `path\0count\n` per text file; -I skips binary files. */
function countLines(out: string): number {
  return out.split("\n").reduce((sum, row) => {
    const [path, n] = row.split("\0");
    return path && !LOCKFILE_RE.test(path) ? sum + (Number(n) || 0) : sum;
  }, 0);
}

/** Undefined on any error or when the 5 second budget runs out, so the judge simply goes without stats. */
export function repoStats(exec: GitExec = gitExec, now: () => number = Date.now): RepoStats | undefined {
  const start = now();
  const left = () => BUDGET_MS - (now() - start);
  try {
    const paths = exec(["ls-files", "-z"], left()).split("\0").filter(Boolean);
    if (left() <= 0) return undefined;
    const lines = countLines(exec(["grep", "-I", "-c", "-z", "", "--"], left()));
    if (left() <= 0) return undefined;
    return {
      files: paths.length,
      lines,
      packages: paths.filter((p) => /(^|\/)package\.json$/.test(p)).length,
      languages: topLanguages(paths),
    };
  } catch {
    return undefined;
  }
}

export const statsLine = (s: RepoStats): string =>
  `${s.files} files, ${s.lines.toLocaleString("en-US")} lines, ${s.packages} package(s), top languages: ${s.languages.join(", ") || "none"}`;
