import { extractPaths, scoreTicket, type Criterion, type Readiness } from "./readiness.ts";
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

export function decide(issue: Issue, cfg: Config = defaultConfig): Intake {
  const readiness = scoreTicket({ title: issue.title, body: issue.body ?? "" });
  const paths = extractPaths(`${issue.title}\n${issue.body ?? ""}`);
  const workItem: WorkItem = {
    readinessScore: readiness.score,
    blocked: readiness.blocked,
    filesTouched: Math.max(1, paths.length),
    changedLines: UNKNOWN_CHANGED_LINES,
    paths,
  };
  const decision = route(workItem, cfg);
  return { readiness, workItem, decision, comment: renderComment(readiness, workItem, decision) };
}

function renderComment(r: Readiness, w: WorkItem, d: Decision): string {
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
    const asks = (Object.keys(r.criteria) as Criterion[]).filter((c) => r.criteria[c].points < 2).map((c) => `- ${QUESTIONS[c]}`);
    if (asks.length) head.push("Please answer:", ...asks);
  }
  const rows = Object.entries(r.criteria).map(([k, v]) => `| ${k} | ${v.points}/2 | ${v.why} |`);
  return [
    ...head.filter(Boolean),
    "",
    `Readiness ${r.score}/10 from ticket text. Size is a guess: ${w.filesTouched} file(s) named, changed lines assumed ${w.changedLines}.`,
    "",
    "| Criterion | Score | Why |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}
