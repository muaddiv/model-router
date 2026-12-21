#!/usr/bin/env node
// Usage: node src/score.ts [ticket.json]   ticket = {"title","body","repoLinked"?}
// Prints the rubric result plus the readinessScore/blocked fields the router takes.
import { readFileSync } from "node:fs";
import { scoreTicket, type Ticket } from "./readiness.ts";

const isText = (v: unknown): v is string => typeof v === "string";

function parseTicket(v: unknown): Ticket {
  const t = v as Partial<Ticket> | null;
  const textOk = isText(t?.title) && isText(t?.body);
  const repoOk = t?.repoLinked === undefined || typeof t.repoLinked === "boolean";
  if (!textOk || !repoOk) throw new Error('ticket must be {"title": string, "body": string, "repoLinked"?: boolean}');
  return t as Ticket;
}

try {
  const r = scoreTicket(parseTicket(JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"))));
  console.log(JSON.stringify({ readinessScore: r.score, blocked: r.blocked, criteria: r.criteria }, null, 2));
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(2);
}
