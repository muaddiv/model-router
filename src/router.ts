// Rule-based model router. Policy and thresholds come from the Ticket-to-PR research
// report ("Starter routing policy"); they are starting guesses to calibrate on real tickets.

import { DEFAULT_FLAGS, type Flags } from "./flags.ts";

export type Tier = "haiku" | "sonnet" | "opus"; // the Claude Agent SDK per-subagent `model` values
const TIERS: readonly Tier[] = ["haiku", "sonnet", "opus"];

export interface WorkItem {
  /** Readiness rubric total, 0-10 (see report section 4). */
  readinessScore: number;
  /** True when a plan was generated for a thin ticket; then size signals come from the plan. */
  hasPlan?: boolean;
  /** Open design question or no repo linked: never run a model. */
  blocked?: boolean;
  filesTouched: number;
  changedLines: number;
  paths?: string[];
  newModule?: boolean;
  crossCutting?: boolean;
  schemaChange?: boolean;
  estimatedInputTokens?: number;
}

export type Decision =
  | { action: "ask-human"; reason: string }
  | { action: "plan-first"; reason: string; plannerTier: Tier }
  | {
      action: "run";
      tier: Tier;
      reason: string;
      requiresHumanPlanApproval: boolean;
      tokenBudget: number;
    };

export interface Config {
  riskPaths: RegExp[];
  tokenBudget: Record<Tier, number>;
  /** Which optional gates and kill switches are on. Optional gates are off; kill switches are on by default. */
  flags: Flags;
}

export const defaultConfig: Config = {
  // Define per repo: auth, payments, migrations, build/CI config, dependency upgrades.
  riskPaths: [
    /(^|\/)(auth|payments?|billing|migrations?)(\/|\.|$)/i,
    /(^|\/)\.github\/workflows\//,
    /(^|\/)(Dockerfile|Makefile)$/,
    /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|go\.(mod|sum)|Cargo\.(toml|lock)|requirements.*\.txt|pyproject\.toml)$/,
  ],
  // Haiku/Sonnet from the report; Opus is a guess (report gives none).
  tokenBudget: { haiku: 150_000, sonnet: 1_000_000, opus: 2_000_000 },
  flags: DEFAULT_FLAGS,
};

const HAIKU_PROMPT_LIMIT = 100_000; // above this Haiku 5.5 bills 5x
const max = (a: Tier, b: Tier): Tier => (TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b);
const up = (t: Tier): Tier => TIERS[Math.min(TIERS.indexOf(t) + 1, TIERS.length - 1)]!;

/** Each rule returns why it demands `tier`, or undefined when it does not apply. */
const SIZE_RULES: { tier: Tier; why: (i: WorkItem) => string | undefined }[] = [
  { tier: "sonnet", why: (i) => (i.readinessScore < 8 ? `thin ticket (readiness ${i.readinessScore} < 8)` : undefined) },
  { tier: "sonnet", why: (i) => (i.filesTouched > 1 ? `${i.filesTouched} files` : undefined) },
  { tier: "sonnet", why: (i) => (i.changedLines >= 30 ? `${i.changedLines} changed lines` : undefined) },
  { tier: "sonnet", why: (i) => ((i.estimatedInputTokens ?? 0) > HAIKU_PROMPT_LIMIT ? "prompt over 100k tokens (Haiku 5x surcharge)" : undefined) },
  { tier: "opus", why: (i) => (i.filesTouched > 5 ? `${i.filesTouched} files` : undefined) },
  { tier: "opus", why: (i) => (i.newModule ? "new module" : undefined) },
  { tier: "opus", why: (i) => (i.crossCutting ? "cross-cutting change" : undefined) },
  { tier: "opus", why: (i) => (i.schemaChange ? "schema change" : undefined) },
];

/** Gates that stop a ticket before any model runs. Each is skipped unless its flag is on. */
const GATES: { flag: keyof Flags; check: (i: WorkItem) => Decision | undefined }[] = [
  { flag: "askHuman", check: (i) => (i.blocked ? { action: "ask-human", reason: "open design question or missing repo" } : undefined) },
  { flag: "askHuman", check: (i) => (i.readinessScore < 5 ? { action: "ask-human", reason: `readiness ${i.readinessScore} < 5` } : undefined) },
  {
    flag: "planFirst",
    check: (i) =>
      i.readinessScore < 8 && !i.hasPlan
        ? { action: "plan-first", reason: `readiness ${i.readinessScore} is thin`, plannerTier: "sonnet" }
        : undefined,
  },
];

function gate(item: WorkItem, flags: Flags): Decision | undefined {
  return GATES.filter((g) => flags[g.flag])
    .map((g) => g.check(item))
    .find((d) => d !== undefined);
}

/** What the switched-off gates would have said, so the reason shows what the flag is hiding. */
function skippedGates(item: WorkItem, flags: Flags): string[] {
  return GATES.filter((g) => !flags[g.flag]).flatMap((g) => {
    const d = g.check(item);
    return d ? [`${g.flag} flag off (would be ${d.action}: ${d.reason})`] : [];
  });
}

/** Risk-path and Haiku rules, each behind its flag. Notes say what a switched-off flag would have done. */
function adjust(sized: Tier, risky: string | undefined, f: Flags): { tier: Tier; notes: string[] } {
  const notes: string[] = [];
  let tier = sized;
  if (risky) {
    if (f.riskTierBump) {
      tier = up(tier);
      notes.push(`risk path ${risky}: one tier up`);
    } else notes.push(`riskTierBump flag off (risk path ${risky} would go one tier up)`);
    if (!f.humanPlanApproval) notes.push(`humanPlanApproval flag off (risk path ${risky} would need plan approval)`);
  }
  if (!f.haikuRouting && tier === "haiku") {
    tier = "sonnet";
    notes.push("haikuRouting flag off (would be haiku)");
  }
  return { tier, notes };
}

export function route(item: WorkItem, cfg: Config = defaultConfig): Decision {
  const gated = gate(item, cfg.flags);
  if (gated) return gated;

  // When signals disagree, the highest tier wins.
  const hits = SIZE_RULES.flatMap((r) => {
    const why = r.why(item);
    return why ? [{ tier: r.tier, why }] : [];
  });
  const sized = hits.reduce<Tier>((t, h) => max(t, h.tier), "haiku");
  const reasons = hits.filter((h) => h.tier === sized).map((h) => h.why);

  const risky = (item.paths ?? []).find((p) => cfg.riskPaths.some((r) => r.test(p)));
  const { tier, notes } = adjust(sized, risky, cfg.flags);
  reasons.push(...notes, ...skippedGates(item, cfg.flags));

  return {
    action: "run",
    tier,
    reason: reasons.join("; ") || "small, ready, low-risk",
    requiresHumanPlanApproval: risky !== undefined && cfg.flags.humanPlanApproval,
    tokenBudget: cfg.tokenBudget[tier],
  };
}

export interface RunState {
  tier: Tier;
  /** Consecutive failed test runs with the same error. */
  sameErrorFailures: number;
  touchedOutsideAllowedFiles: boolean;
  tokensUsed: number;
  testsPassing: boolean;
}

export type Escalation =
  | { action: "continue" }
  | { action: "escalate"; tier: Tier; reason: string }
  | { action: "stop"; reason: string };

export function escalate(s: RunState, cfg: Config = defaultConfig): Escalation {
  if (!cfg.flags.escalation) return { action: "continue" };
  const reason = s.sameErrorFailures >= 2
    ? "tests failed twice on the same error"
    : s.touchedOutsideAllowedFiles
      ? "touched a file outside the plan's allowed list"
      : !s.testsPassing && s.tokensUsed >= cfg.tokenBudget[s.tier] / 2
        ? "half the token budget used without a passing test"
        : undefined;
  if (!reason) return { action: "continue" };
  if (s.tier === "opus") return { action: "stop", reason: `${reason}; already on opus, hand to a person` };
  return { action: "escalate", tier: up(s.tier), reason };
}

// $/MTok list prices from the report (Dec 2026). Haiku rates x5 above 100k-token prompts.
const PRICE: Record<Tier, { in: number; out: number }> = {
  haiku: { in: 0.1, out: 0.5 },
  sonnet: { in: 2, out: 10 },
  opus: { in: 4, out: 20 },
};

export function estimateCostUsd(tier: Tier, inputTokens: number, outputTokens: number): number {
  const p = PRICE[tier];
  const k = tier === "haiku" && inputTokens > HAIKU_PROMPT_LIMIT ? 5 : 1;
  return ((inputTokens * p.in + outputTokens * p.out) * k) / 1e6;
}
