#!/usr/bin/env node
// Usage: node src/score.ts [--llm] [ticket.json]   ticket = {"title","body","repoLinked"?}
// Prints the rubric result plus the readinessScore/blocked fields the router takes.
// --llm asks a model (an OpenAI-compatible API if LLM_API_KEY is set, else the local claude CLI, else ANTHROPIC_API_KEY) instead of keyword heuristics.
import { readFileSync } from "node:fs";
import { loadFlags } from "./flags.ts";
import { defaultComplete } from "./llm.ts";
import { scoreWithLlm } from "./llm-readiness.ts";
import { scoreTicket, type Ticket } from "./readiness.ts";

const isText = (v: unknown): v is string => typeof v === "string";

function isTicket(t: Partial<Ticket> | null): t is Ticket {
  if (![t?.title, t?.body].every(isText)) return false;
  return t?.repoLinked === undefined || typeof t.repoLinked === "boolean";
}

function parseTicket(v: unknown): Ticket {
  if (!isTicket(v as Partial<Ticket> | null)) throw new Error('ticket must be {"title": string, "body": string, "repoLinked"?: boolean}');
  return v as Ticket;
}

try {
  const args = process.argv.slice(2);
  const llm = args.includes("--llm");
  const flags = await loadFlags();
  if (llm && !flags.llmScoring) throw new Error("--llm is behind the llmScoring feature flag, which is off");
  const file = args.find((a) => a !== "--llm");
  const ticket = parseTicket(JSON.parse(readFileSync(file ?? 0, "utf8")));
  const r = llm ? await scoreWithLlm(ticket, defaultComplete(undefined, undefined, flags)) : scoreTicket(ticket);
  console.log(JSON.stringify({ readinessScore: r.score, blocked: r.blocked, criteria: r.criteria }, null, 2));
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
