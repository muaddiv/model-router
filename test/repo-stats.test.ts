import { test } from "node:test";
import assert from "node:assert/strict";
import { repoStats, statsLine, type GitExec } from "../src/repo-stats.ts";

const NUL = "\0";
const row = (path: string, n: number) => `${path}${NUL}${n}\n`;
const fake = (files: string[], grep: string): GitExec => (args) => {
  if (args[0] === "ls-files") return files.join("\0") + "\0";
  if (args[0] === "grep") return grep;
  throw new Error(`unexpected git ${args[0]}`);
};

test("counts files, lines, packages and the top 3 languages", () => {
  const files = ["a.ts", "b.ts", "c.ts", "d.py", "e.py", "f.go", "g.md", "package.json", "web/package.json", "package-lock.json"];
  const grep = [row("a.ts", 100), row("d.py", 50), row("package-lock.json", 999999), row("package.json", 10)].join("");
  const s = repoStats(fake(files, grep));
  assert.deepEqual(s, { files: 10, lines: 160, packages: 2, languages: ["json", "ts", "py"] });
});

test("lockfiles never count toward lines, binary files are skipped by git grep -I", () => {
  const s = repoStats(fake(["yarn.lock", "x.png", "a.ts"], row("yarn.lock", 500) + row("a.ts", 3)));
  assert.equal(s?.lines, 3);
});

test("any git error gives undefined", () => {
  assert.equal(repoStats(() => { throw new Error("not a git repo"); }), undefined);
});

test("the 5 second budget is a hard cap", () => {
  let t = 0;
  const slow: GitExec = (args) => { t += 6000; return args[0] === "ls-files" ? "a.ts\0" : ""; };
  assert.equal(repoStats(slow, () => t), undefined);
  const seen: number[] = [];
  repoStats((args, ms) => { seen.push(ms); return args[0] === "ls-files" ? "a.ts\0" : ""; }, () => 0);
  assert.deepEqual(seen, [5000, 5000]); // each git call is handed what is left of the budget
});

test("statsLine is one readable line", () => {
  assert.equal(statsLine({ files: 3, lines: 1200, packages: 1, languages: ["ts"] }), "3 files, 1,200 lines, 1 package(s), top languages: ts");
});
