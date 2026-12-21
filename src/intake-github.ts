#!/usr/bin/env node
// GitHub Issues intake. Reads an `issues` event payload, routes the issue, and comments the decision.
// Usage: node src/intake-github.ts [--dry-run] [event.json]   (default $GITHUB_EVENT_PATH)
// Needs `gh` and GH_TOKEN with issues:write unless --dry-run. Issue text is only ever read as data.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { decide, MARKER, type Issue } from "./intake.ts";

interface Event {
  issue?: { number?: unknown; title?: unknown; body?: unknown };
  repository?: { full_name?: unknown };
}

function parseEvent(raw: string): { issue: Issue; repo: string } {
  const ev = JSON.parse(raw) as Event;
  const i = ev.issue;
  const repo = process.env.GITHUB_REPOSITORY ?? ev.repository?.full_name;
  if (typeof i?.number !== "number" || typeof i.title !== "string" || (i.body != null && typeof i.body !== "string"))
    throw new Error("event has no issue with number, title and body");
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("cannot tell which repository (set GITHUB_REPOSITORY)");
  return { issue: { number: i.number, title: i.title, body: (i.body as string | null) ?? null }, repo };
}

const gh = (...args: string[]) => execFileSync("gh", args, { encoding: "utf8" });

/** Update our earlier comment if there is one, so relabelling does not stack comments. */
function upsertComment(repo: string, n: number, body: string): void {
  const existing = JSON.parse(gh("api", "--paginate", `repos/${repo}/issues/${n}/comments`)) as { id: number; body: string }[];
  const mine = existing.find((c) => c.body.startsWith(MARKER));
  if (mine) gh("api", "--method", "PATCH", `repos/${repo}/issues/comments/${mine.id}`, "-f", `body=${body}`);
  else gh("api", "--method", "POST", `repos/${repo}/issues/${n}/comments`, "-f", `body=${body}`);
}

try {
  const args = process.argv.slice(2);
  const dry = args.includes("--dry-run");
  const path = args.find((a) => a !== "--dry-run") ?? process.env.GITHUB_EVENT_PATH;
  if (!path) throw new Error("no event file: pass a path or set GITHUB_EVENT_PATH");
  const { issue, repo } = parseEvent(readFileSync(path, "utf8"));
  const { comment, decision } = decide(issue);
  if (dry) console.log(comment);
  else {
    upsertComment(repo, issue.number, comment);
    console.log(`commented on ${repo}#${issue.number}: ${decision.action}`);
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
