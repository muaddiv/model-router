// Deterministic readiness rubric (report section 4): 5 criteria scored 0-2, total 0-10.
// The LLM scorer in the report is a later, optional layer; this one is free and repeatable.

export interface Ticket {
  title: string;
  body: string;
  /** false when the ticket links no repo; unknown (undefined) is not penalised. */
  repoLinked?: boolean;
}

export type Criterion = "acceptanceCriteria" | "scopeBoundary" | "namedFiles" | "testability" | "openQuestions";

export interface Scored {
  points: 0 | 1 | 2;
  why: string;
}

export interface Readiness {
  /** Feeds WorkItem.readinessScore. */
  score: number;
  /** Feeds WorkItem.blocked: open design question or no repo. */
  blocked: boolean;
  criteria: Record<Criterion, Scored>;
}

const URL_RE = /https?:\/\/\S+/g;
const PATH_RE = /(?:[\w.-]+\/)+[\w.-]+|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|py|go|rs|java|rb|md|json|ya?ml|sql|css|scss|sh)\b/g;
const TBD_RE = /\bTBD\b|\bTODO\b|\?\?\?|to be decided|open question|not sure|undecided|need to decide|figure out/i;

/** Distinct file-like paths named in text, URLs excluded. */
export function extractPaths(text: string): string[] {
  const clean = text.replace(URL_RE, " ");
  return [...new Set(clean.match(PATH_RE) ?? [])];
}

const pts = (points: 0 | 1 | 2, why: string): Scored => ({ points, why });

const CRITERIA: Record<Criterion, (text: string) => Scored> = {
  acceptanceCriteria(text) {
    const checklist = (text.match(/^\s*[-*]\s*\[[ xX]\]/gm) ?? []).length;
    const headed = /acceptance criteria|definition of done|expected (behaviou?r|result)/i.test(text);
    const bullets = (text.match(/^\s*(?:[-*]|\d+\.)\s+\S/gm) ?? []).length;
    const hasChecklist = checklist >= 2;
    const hasHeadedList = headed && bullets >= 1;
    if (hasChecklist || hasHeadedList) return pts(2, "explicit acceptance criteria");
    if (/\b(should|must|expected to|given .* when .* then)\b/i.test(text)) return pts(1, "implied behaviour (should/must) but no criteria list");
    return pts(0, "no acceptance criteria");
  },
  scopeBoundary(text) {
    if (/out of scope|non-goals?|not in scope|do not change|don't change/i.test(text)) return pts(2, "explicit out-of-scope");
    if (/\bonly\b|limited to|\bjust\b/i.test(text)) return pts(1, "scope hinted with 'only' or 'limited to'");
    return pts(0, "no scope boundary");
  },
  namedFiles(text) {
    const paths = extractPaths(text);
    if (paths.length) return pts(2, `names ${paths.length} file path(s)`);
    if (/`[A-Za-z_][\w.]*(\(\))?`/.test(text)) return pts(1, "names code identifiers but no file paths");
    return pts(0, "no files or components named");
  },
  testability(text) {
    if (/\b(npm|pnpm|yarn|pytest|go test|cargo test|make)\b[^\n]*\btest/i.test(text) || /`[^`\n]*test[^`\n]*`/i.test(text))
      return pts(2, "names a test command");
    if (/\b(tests?|repro|reproduce|steps to reproduce|expected)\b/i.test(text)) return pts(1, "mentions tests or repro but no command");
    return pts(0, "no way to check the result");
  },
  openQuestions(text) {
    if (TBD_RE.test(text)) return pts(0, "TBD marker or open question");
    if (text.includes("?")) return pts(1, "contains a question mark");
    return pts(2, "no open questions");
  },
};

/** Turn per-criterion points into the gate inputs. Shared by the heuristic and LLM scorers. */
export function finalize(criteria: Record<Criterion, Scored>, repoLinked?: boolean): Readiness {
  const all = Object.values(criteria);
  const total = all.reduce((n, c) => n + c.points, 0);
  // Report gate: "Ready" is 8-10 with no zero, so a zero caps the score into plan-first range.
  const score = all.some((c) => c.points === 0) ? Math.min(total, 7) : total;
  const blocked = criteria.openQuestions.points === 0 || repoLinked === false;
  return { score, blocked, criteria };
}

export const hasTbd = (text: string): boolean => TBD_RE.test(text);

export function scoreTicket(ticket: Ticket): Readiness {
  const text = `${ticket.title}\n${ticket.body}`;
  const criteria = Object.fromEntries(
    Object.entries(CRITERIA).map(([name, fn]) => [name, fn(text)]),
  ) as Record<Criterion, Scored>;
  return finalize(criteria, ticket.repoLinked);
}
