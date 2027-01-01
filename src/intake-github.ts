#!/usr/bin/env node
// GitHub Issues intake. Reads an `issues` event payload, routes the issue, and comments the decision.
// Usage: node src/intake-github.ts [--dry-run] [--config model-router.config.json] [event.json]   (default $GITHUB_EVENT_PATH)
// Config lookup: --config, else MODEL_ROUTER_CONFIG, else ./model-router.config.json if present, else defaults.
// Needs `gh` and GH_TOKEN with issues:write unless --dry-run. Issue text is only ever read as data.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { loadFlags } from "./flags.ts";
import { decide, MARKER, type Issue, type JudgeDeps } from "./intake.ts";
import { defaultComplete } from "./llm.ts";
import { repoStats } from "./repo-stats.ts";
import { defaultConfig, type Config } from "./router.ts";
import { InputError, parseConfig } from "./validate.ts";

interface RawIssue { number?: unknown; title?: unknown; body?: unknown }
interface Event { issue?: RawIssue; repository?: { full_name?: unknown } }

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const DEFAULT_CONFIG_FILE = "model-router.config.json";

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

function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new InputError(`cannot read ${what}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new InputError(`${what} is not valid JSON: ${(e as Error).message}`);
  }
}

function takeConfigFlag(args: string[]): string | undefined {
  const i = args.indexOf("--config");
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (!value) throw new InputError("--config needs a path");
  args.splice(i, 2);
  return value;
}

function loadConfig(explicit: string | undefined): Config {
  const path = explicit ?? (process.env.MODEL_ROUTER_CONFIG || undefined) ?? (existsSync(DEFAULT_CONFIG_FILE) ? DEFAULT_CONFIG_FILE : undefined);
  return path ? parseConfig(readJson(path, `config ${path}`)) : defaultConfig;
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
  if (dry) args.splice(args.indexOf("--dry-run"), 1);
  const cfg = loadConfig(takeConfigFlag(args));
  const path = args[0] ?? process.env.GITHUB_EVENT_PATH;
  if (!path) throw new Error("no event file: pass a path or set GITHUB_EVENT_PATH");
  const { issue, repo } = parseEvent(readFileSync(path, "utf8"));
  // Unless llmScoring is switched off: measure the checkout and let the judge read the ticket.
  const judge: JudgeDeps | undefined = flags.llmScoring ? { complete: defaultComplete(undefined, undefined, flags), stats: repoStats() } : undefined;
  const { comment, decision } = await decide(issue, { ...cfg, flags }, judge);
  if (dry) console.log(comment);
  else {
    upsertComment(repo, issue.number, comment);
    console.log(`commented on ${repo}#${issue.number}: ${decision.action}`);
  }
} catch (e) {
  if (e instanceof InputError) {
    console.error(`error: ${e.message}`);
    process.exit(2);
  }
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
