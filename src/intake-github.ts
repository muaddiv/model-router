#!/usr/bin/env node
// GitHub Issues intake. Reads an `issues` event payload, routes the issue, and comments the decision.
// Usage: node src/intake-github.ts [--dry-run] [event.json]   (default $GITHUB_EVENT_PATH)
// Needs `gh` and GH_TOKEN with issues:write unless --dry-run. Issue text is only ever read as data.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { loadFlags } from "./flags.ts";
import { decide, MARKER, type Issue, type JudgeDeps } from "./intake.ts";
import { defaultComplete } from "./llm.ts";
import { repoStats } from "./repo-stats.ts";
import { defaultConfig } from "./router.ts";

interface RawIssue { number?: unknown; title?: unknown; body?: unknown }
interface Event { issue?: RawIssue; repository?: { full_name?: unknown } }

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

function validIssue(i: RawIssue | undefined): i is { number: number; title: string; body?: string | null } {
  if (typeof i?.number !== "number") return false;
  if (typeof i.title !== "string") return false;
  return i.body == null || typeof i.body === "string";
}

function repoOf(ev: Event): string {
  const repo = process.env.GITHUB_REPOSITORY ?? ev.repository?.full_name;
  if (typeof repo !== "string" || !REPO_RE.test(repo)) throw new Error("cannot tell which repository (set GITHUB_REPOSITORY)");
  return repo;
}

function parseEvent(raw: string): { issue: Issue; repo: string } {
  const ev = JSON.parse(raw) as Event;
  if (!validIssue(ev.issue)) throw new Error("event has no issue with number, title and body");
  const { number, title, body } = ev.issue;
  return { issue: { number, title, body: body ?? null }, repo: repoOf(ev) };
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
  const flags = await loadFlags();
  if (!flags.githubIntake) {
    console.log("githubIntake feature flag is off: skipping");
    process.exit(0);
  }
  const args = process.argv.slice(2);
  const dry = args.includes("--dry-run");
  const path = args.find((a) => a !== "--dry-run") ?? process.env.GITHUB_EVENT_PATH;
  if (!path) throw new Error("no event file: pass a path or set GITHUB_EVENT_PATH");
  const { issue, repo } = parseEvent(readFileSync(path, "utf8"));
  // Only with llmScoring on: measure the checkout and let the judge read the ticket.
  const judge: JudgeDeps | undefined = flags.llmScoring ? { complete: defaultComplete(undefined, undefined, flags), stats: repoStats() } : undefined;
  const { comment, decision } = await decide(issue, { ...defaultConfig, flags }, judge);
  if (dry) console.log(comment);
  else {
    upsertComment(repo, issue.number, comment);
    console.log(`commented on ${repo}#${issue.number}: ${decision.action}`);
  }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
