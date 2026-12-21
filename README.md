# model-router

Picks the cheapest Claude tier (Haiku, Sonnet or Opus) that can do a work item, based on its size and risk. **Work in progress.** Only the routing core exists today; the ticket-tracker integrations are not built.

It is the router piece of a planned ticket-to-PR pipeline (ticket, readiness gate, planner, **router**, sandboxed agent, PR). The design and policy come from an internal research report; the thresholds are starting guesses, not measured values.

## Status

| Piece | State |
| --- | --- |
| Rule-based router (`route`) | Done, tested |
| Readiness gate outcomes (`ask-human`, `plan-first`, `run`) | Done, but the readiness score is an input you supply |
| Risk-path tier bump and plan-approval flag | Done |
| Escalation rules (`escalate`) | Done as a library function, no CLI |
| Cost estimate (`estimateCostUsd`) | Done, list prices from Dec 2026 |
| CLI (`src/cli.ts`) | Routing only; no input validation, bad JSON prints a stack trace |
| Readiness scorer (Haiku rubric) | Not built |
| Planner for thin tickets | Not built |
| Haiku triage for ambiguous cases | Not built |
| GitHub Issues, Linear, Jira intake | Not built |
| Agent execution (Claude Agent SDK in a sandbox) and PR opening | Not built |
| Eval set from closed tickets and routing-error metrics | Not built |
| Per-repo config (risk paths, budgets) from a file | Not built; edit `defaultConfig` in `src/router.ts` |

Thresholds have not been calibrated on real tickets, and the Haiku-versus-Sonnet quality gap is unmeasured. The Opus token budget (2M) is a guess.

## How routing works

Input is a work item. Output is one of three decisions.

1. **Gate.** `blocked`, or readiness under 5, gives `ask-human`. Readiness 5 to 7 with no plan gives `plan-first` (planner on Sonnet).
2. **Size.** The highest tier any rule demands wins.
   - Haiku: readiness 8+, one file, under 30 changed lines.
   - Sonnet: 2 to 5 files, 30+ lines, a thin ticket that has a plan, or an input prompt over 100k tokens (Haiku bills 5x above that).
   - Opus: more than 5 files, a new module, a cross-cutting change, or a schema change.
3. **Risk.** A path in auth, payments, billing, migrations, CI workflows, Dockerfile/Makefile or dependency manifests raises the tier one step and sets `requiresHumanPlanApproval`.

`escalate(state)` is for the orchestrator to call mid-run. It moves up one tier after two failed test runs on the same error, an edit outside the plan's allowed files, or half the token budget spent with no passing test. A run already on Opus returns `stop`.

## Setup

Requires Node 22.18 or later (runs TypeScript directly, no build step).

```bash
git clone git@github.com:muaddiv/model-router.git
cd model-router
npm install
npm test
```

## Use it

### CLI

```bash
echo '{"readinessScore":9,"filesTouched":3,"changedLines":40,"paths":["src/auth/login.ts"]}' | node src/cli.ts
```

```json
{
  "action": "run",
  "tier": "opus",
  "reason": "3 files; 40 changed lines; risk path src/auth/login.ts: one tier up",
  "requiresHumanPlanApproval": true,
  "tokenBudget": 2000000
}
```

Work item fields: `readinessScore` (0 to 10), `filesTouched`, `changedLines` (required); `hasPlan`, `blocked`, `paths`, `newModule`, `crossCutting`, `schemaChange`, `estimatedInputTokens` (optional). A file path works in place of stdin.

### Library

```ts
import { route, escalate, estimateCostUsd } from "./src/router.ts";

const d = route({ readinessScore: 9, filesTouched: 1, changedLines: 12 });
// { action: "run", tier: "haiku", ... }

escalate({ tier: "haiku", sameErrorFailures: 2, touchedOutsideAllowedFiles: false, tokensUsed: 0, testsPassing: false });
// { action: "escalate", tier: "sonnet", ... }

estimateCostUsd("sonnet", 80_000, 8_000); // 0.24
```

`tier` values (`haiku`, `sonnet`, `opus`) are the model names the Claude Agent SDK accepts per subagent.

## Connecting a ticket tracker (planned)

None of these integrations exist yet. This is the intended shape, so you can build the glue or follow the roadmap. In every case your integration must produce a work item (the fields above) before calling the router.

**Common steps**

1. Pick one explicit trigger, such as a label (`ai-implement`) or delegating the issue to the agent. Never auto-start on every new ticket.
2. Score readiness (0 to 10) and estimate files, lines and paths touched. The scorer and planner that do this are not built, so today these come from you or your own script.
3. Call `route()` and act on the decision: post questions on the ticket for `ask-human`, run a planner for `plan-first`, or start the agent on the chosen `tier`.
4. During the run, call `escalate()` after each test run and follow its answer.
5. The agent opens a PR. A person reviews and merges; keep branch protection on so the agent cannot.

**GitHub Issues.** Trigger with a GitHub Actions workflow on `issues` events (`opened`, `assigned` or `labeled`) filtered to your label. The workflow runs your scoring step, then `node src/cli.ts`. Use a repo-scoped token only. Not built or tested.

**Linear.** Register a Linear agent app. Assigning an issue to it, or mentioning it, sends an `AgentSessionEvent` webhook (valid for a 60-second window) with the issue and comments. Your handler builds the work item, calls the router, and uses Linear's agent activities to ask clarifying questions or report progress. Not built.

**Jira.** Install an agent as a Marketplace app for assign or mention triggers, and read the issue through the Atlassian Rovo MCP server. Plain Jira webhooks or Automation rules as a trigger are unverified. Not built.

## Verifying changes

A project skill drives the real CLI and library and writes evidence:

```bash
.claude/skills/verify-model-router/scripts/verify.sh
```

Needs `jq` and Node. Evidence goes to `.verify-evidence/` (gitignored).

## Roadmap

Following the research report's order, measurement before sophistication:

1. Readiness scorer and planner, with clarifying questions posted on the ticket.
2. Eval set (100 to 200 closed tickets with merged PRs) and a replay script, to calibrate thresholds and compare routed runs against an all-Sonnet baseline.
3. Linear intake first, then GitHub Issues, then Jira.
4. Agent execution in a sandbox, per-task token and time caps, PR opening.
5. Haiku triage for ambiguous cases, per-repo config file, then metrics (PR acceptance by tier, cost per merged PR, router error rate, escalation rate).
