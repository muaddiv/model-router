#!/usr/bin/env node
// Usage: node src/score.ts [ticket.json]   ticket = {"title","body","repoLinked"?}
// Prints the rubric result plus the readinessScore/blocked fields the router takes.
import { readFileSync } from "node:fs";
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
  const r = scoreTicket(parseTicket(JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"))));
  console.log(JSON.stringify({ readinessScore: r.score, blocked: r.blocked, criteria: r.criteria }, null, 2));
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
