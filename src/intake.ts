import { extractPaths, scoreTicket, type Criterion, type Readiness } from "./readiness.ts";
import { judgeTicket, workItemFromJudgment, type Judged } from "./judge.ts";
import type { Complete } from "./llm.ts";
import { statsLine, type RepoStats } from "./repo-stats.ts";
import { defaultConfig, route, type Config, type Decision, type WorkItem } from "./router.ts";

export const MARKER = "<!-- model-router -->";

export interface Issue {
  number: number;
  title: string;
  body: string | null;
}

// A ticket does not say how big the diff will be. Until a planner estimates it, assume 30 lines,
// the router's Sonnet threshold, so an unknown size never routes to Haiku.
const UNKNOWN_CHANGED_LINES = 30;

const QUESTIONS: Record<Criterion, string> = {
  acceptanceCriteria: "What are the acceptance criteria? A checklist of observable outcomes works best.",
  scopeBoundary: "What is out of scope?",
  namedFiles: "Which files or components should change?",
  testability: "How do we check it worked? Name a test command or repro steps.",
  openQuestions: "Resolve the open question or TBD in this ticket.",
};

export interface Intake {
  readiness: Readiness;
  workItem: WorkItem;
  decision: Decision;
  comment: string;
}

/** What the judge path needs: a completion backend and, if the checkout could be measured, repo stats. */
export interface JudgeDeps {
  complete: Complete;
  stats?: RepoStats;
}

const FALLBACK_NOTE = "Judge unavailable, used the keyword scorer.";

export async function decide(issue: Issue, cfg: Config = defaultConfig, judge?: JudgeDeps): Promise<Intake> {
  const ticket = { title: issue.title, body: issue.body ?? "" };
  const paths = extractPaths(`${ticket.title}\n${ticket.body}`);
  const readiness = scoreTicket(ticket);
  if (!cfg.flags.llmScoring) return keywordIntake(readiness, paths, cfg);

  const judged = judge && (await judgeTicket(ticket, judge.complete, judge.stats));
  if (!judged) return keywordIntake(readiness, paths, cfg, FALLBACK_NOTE);
  const workItem = workItemFromJudgment(judged.judgment, paths, UNKNOWN_CHANGED_LINES);
  const decision = route(workItem, cfg);
  return { readiness, workItem, decision, comment: renderJudged(judged, decision, judge.stats) };
}

function keywordIntake(readiness: Readiness, paths: string[], cfg: Config, note?: string): Intake {
  const workItem: WorkItem = {
    readinessScore: readiness.score,
    blocked: readiness.blocked,
    filesTouched: Math.max(1, paths.length),
    changedLines: UNKNOWN_CHANGED_LINES,
    paths,
  };
  const decision = route(workItem, cfg);
  return { readiness, workItem, decision, comment: renderComment(readiness, workItem, decision, note) };
}

/** Header lines shared by both comments; `asks` are the questions shown when a human is needed. */
function headLines(d: Decision, asks: string[]): string[] {
  const head: string[] = [MARKER, "### Model router"];
  if (d.action === "run") {
    head.push(
      `**Route to \`${d.tier}\`.** ${d.reason}.`,
      d.requiresHumanPlanApproval ? "A human must approve the plan first (risk path touched)." : "",
      `Token budget: ${d.tokenBudget.toLocaleString("en-US")}.`,
    );
  } else if (d.action === "plan-first") {
    head.push(`**Plan first** (planner on \`${d.plannerTier}\`). ${d.reason}.`);
  } else {
    head.push(`**Needs a human before any model runs.** ${d.reason}.`);
    if (asks.length) head.push("Please answer:", ...asks);
  }
  return head.filter(Boolean);
}

/** Model-written text goes into a public comment: one line, and no live @mentions. */
const plain = (s: string) => s.replace(/\s+/g, " ").replaceAll("@", "@\u200b").trim();

function scaleBits(j: Judged["judgment"]): string {
  const bits = [
    j.filesTouched === undefined ? undefined : `files \`${j.filesTouched}\``,
    j.changedLines === undefined ? undefined : `lines \`${j.changedLines}\``,
    j.needsPlan === undefined ? undefined : `needsPlan \`${j.needsPlan}\``,
  ].filter((b): b is string => b !== undefined);
  return bits.length ? `, ${bits.join(", ")}` : ", scale unavailable";
}

function renderJudged(j: Judged, d: Decision, stats?: RepoStats): string {
  const { type, effort, risk, confidence, gaps } = j.judgment;
  const asks = gaps.filter((g) => g.kind === "needs_decision").map((g) => `- ${plain(g.what)}`);
  return [
    ...headLines(d, asks),
    "",
    `Judged by a model: type \`${type}\`, effort \`${effort}\`, risk \`${risk}\`, confidence \`${confidence}\`${scaleBits(j.judgment)}${j.confidenceLowered ? " (lowered: no quote from the ticket checked out)" : ""}.`,
    plain(j.reasoning),
    ...(gaps.length ? ["", "Gaps:", ...gaps.map((g) => `- ${plain(g.what)} (${g.kind})`)] : []),
    "",
    `Repo: ${stats ? statsLine(stats) : "stats unavailable"}.`,
  ].join("\n");
}

function renderComment(r: Readiness, w: WorkItem, d: Decision, note?: string): string {
  const asks = (Object.keys(r.criteria) as Criterion[]).filter((c) => r.criteria[c].points < 2).map((c) => `- ${QUESTIONS[c]}`);
  const rows = Object.entries(r.criteria).map(([k, v]) => `| ${k} | ${v.points}/2 | ${v.why} |`);
  return [
    ...headLines(d, d.action === "ask-human" ? asks : []),
    ...(note ? ["", note] : []),
    "",
    `Readiness ${r.score}/10 from ticket text. Size is a guess: ${w.filesTouched} file(s) named, changed lines assumed ${w.changedLines}.`,
    "",
    "| Criterion | Score | Why |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}
