import { defaultConfig, estimateCostUsd, route, type Config, type Tier, type WorkItem } from "./router.ts";

const TIERS: readonly Tier[] = ["haiku", "sonnet", "opus"];
const rank = (t: Tier) => TIERS.indexOf(t);

export interface EvalCase {
  id: string;
  workItem: WorkItem;
  /** Cheapest tier that actually passes this ticket (ground truth, from a human or a real run). */
  minTier: Tier;
  inputTokens: number;
  outputTokens: number;
}

export interface Report {
  total: number;
  /** Cases the router would not run (ask-human or plan-first); excluded from the rest. */
  notRun: number;
  ran: number;
  exact: number;
  /** Routed below minTier: the cheap run fails and escalates. */
  under: number;
  /** Routed above minTier: money wasted. */
  over: number;
  costUsd: { routed: number; allSonnet: number; oracle: number };
  /** Share of routed cost saved against running everything on Sonnet; negative means it cost more. */
  savingsVsAllSonnet: number;
}

/** Cost of attempting tiers from `start` upward until a tier >= minTier succeeds. */
function ladderCost(start: Tier, c: EvalCase): number {
  let cost = 0;
  for (let r = rank(start); r <= rank(c.minTier); r++) cost += estimateCostUsd(TIERS[r]!, c.inputTokens, c.outputTokens);
  return cost;
}

export function replay(cases: EvalCase[], cfg: Config = defaultConfig): Report {
  const rep: Report = {
    total: cases.length, notRun: 0, ran: 0, exact: 0, under: 0, over: 0,
    costUsd: { routed: 0, allSonnet: 0, oracle: 0 }, savingsVsAllSonnet: 0,
  };
  for (const c of cases) {
    const d = route(c.workItem, cfg);
    if (d.action !== "run") {
      rep.notRun++;
      continue;
    }
    rep.ran++;
    if (rank(d.tier) === rank(c.minTier)) rep.exact++;
    else if (rank(d.tier) < rank(c.minTier)) rep.under++;
    else rep.over++;
    // A routed tier at or above minTier passes the first try: one attempt. Below it, pay the escalation ladder.
    rep.costUsd.routed += rank(d.tier) >= rank(c.minTier) ? estimateCostUsd(d.tier, c.inputTokens, c.outputTokens) : ladderCost(d.tier, c);
    // All-Sonnet baseline: one Sonnet attempt, plus Opus only when Sonnet is not enough.
    rep.costUsd.allSonnet += rank(c.minTier) > rank("sonnet") ? ladderCost("sonnet", c) : estimateCostUsd("sonnet", c.inputTokens, c.outputTokens);
    rep.costUsd.oracle += estimateCostUsd(c.minTier, c.inputTokens, c.outputTokens);
  }
  const { routed, allSonnet } = rep.costUsd;
  rep.savingsVsAllSonnet = allSonnet > 0 ? 1 - routed / allSonnet : 0;
  return rep;
}

function isCase(c: any): c is EvalCase {
  if (!c || typeof c.id !== "string") return false;
  if (!c.workItem || !TIERS.includes(c.minTier)) return false;
  return Number.isFinite(c.inputTokens) && Number.isFinite(c.outputTokens);
}

export function parseCases(v: unknown): EvalCase[] {
  if (!Array.isArray(v)) throw new Error("cases file must be a JSON array");
  return v.map((c, i) => {
    if (!isCase(c)) throw new Error(`case ${i} needs id, workItem, minTier (${TIERS.join("|")}), inputTokens, outputTokens`);
    return c;
  });
}
