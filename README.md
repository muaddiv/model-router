# model-router

Picks the cheapest Claude tier (Haiku, Sonnet or Opus) that can do a work item, based on its size and risk. **Work in progress.** It scores and routes a ticket and comments on GitHub issues. It does not run a coding agent or open PRs.

It is the router piece of a planned ticket-to-PR pipeline. The design and policy come from an internal research report. The thresholds are starting guesses, not measured values.

## Status

| Piece | State |
| --- | --- |
| Rule-based router, gate, risk-path bump (`src/router.ts`) | Done |
| Input validation and repo config file (`src/cli.ts`) | Done, `cli.ts` only |
| Readiness scorer, keyword heuristics (`src/score.ts`) | Done |
| Readiness scorer, Haiku (`src/score.ts --llm`) | Done, optional. API-key path only tested with a stub |
| GitHub Issues intake and workflow | Done. The workflow has not yet run on GitHub |
| Eval replay harness (`src/replay.ts`) | Done, with **synthetic** cases only |
| Escalation rules (`escalate`) and cost estimate (`estimateCostUsd`) | Library functions. Nothing calls `escalate` yet |
| Planner for thin tickets | Not built |
| Haiku triage for ambiguous routes | Not built |
| Linear and Jira intake | Not built |
| Agent execution in a sandbox and PR opening | Not built |
| Real eval set from closed tickets | Not built |
| Free local model for scoring (Ollama) | Not built, see [Why does scoring call Claude?](#why-does-scoring-call-claude) |

Thresholds have not been calibrated on real tickets, and the Haiku-versus-Sonnet quality gap is unmeasured. The Opus token budget (2M) is a guess.

## Architecture

### The planned pipeline

Solid boxes exist. Dashed boxes are not built.

```mermaid
flowchart LR
    T[Ticket] --> S[Readiness score]
    S --> R[Router]
    R -->|plan-first| P[Planner]
    P -.-> R
    R -->|run on a tier| A[Coding agent in a sandbox]
    R -->|ask-human| H[Questions on the ticket]
    A -.->|tests fail| E[escalate]
    E -.-> A
    A -.-> PR[Pull request, human review]
    classDef todo stroke-dasharray: 5 5
    class P,A,PR todo
```

### How the code fits together

Arrows point from a file to what it uses.

```mermaid
flowchart TD
    subgraph entry[Entry points]
        cli[cli.ts]
        score[score.ts]
        intakegh[intake-github.ts]
        replaycli[replay.ts]
    end
    subgraph core[Logic]
        validate[validate.ts]
        router[router.ts]
        readiness[readiness.ts]
        llmready[llm-readiness.ts]
        llm[llm.ts]
        intake[intake.ts]
        eval[eval.ts]
    end
    wf[route-issue.yml] --> intakegh
    cli --> validate
    cli --> router
    validate --> router
    score --> readiness
    score -->|--llm only| llmready
    score -->|--llm only| llm
    llmready --> readiness
    intakegh --> intake
    intakegh -->|gh api| gh[(GitHub issue comment)]
    intake --> readiness
    intake --> router
    replaycli --> eval
    eval --> router
    llm -.->|claude CLI, else API| claude[(Haiku)]
```

| Component | What it does |
| --- | --- |
| `router.ts` | The core. `route()` turns a work item into `ask-human`, `plan-first` or `run` with a tier and token budget. Also `escalate()` and `estimateCostUsd()`. Pure functions, no I/O. |
| `validate.ts` | Checks untrusted JSON (work item and config) and reports every problem at once. |
| `cli.ts` | Reads a work item and optional config, validates, routes, prints JSON. Bad input exits 2. |
| `readiness.ts` | Scores a ticket's title and body on five criteria, 0 to 2 each, with keyword rules. Free and repeatable. |
| `llm-readiness.ts` | Same rubric, graded by a model. Validates the reply and blocks on a TBD marker whatever the model says. |
| `llm.ts` | Sends one prompt to Haiku: local `claude` CLI first, Anthropic API as backup. Used only by `llm-readiness.ts`. |
| `score.ts` | CLI for scoring a ticket, heuristic or `--llm`. |
| `intake.ts` | Turns a GitHub issue into a score, a work item, a decision and a comment. No model call. |
| `intake-github.ts` | Reads the Actions event and creates or updates one comment with `gh`. |
| `eval.ts`, `replay.ts` | Replays labelled cases through the router and reports under-routes, over-routes and cost. |

### What happens when you label an issue

```mermaid
sequenceDiagram
    actor You
    participant GH as GitHub
    participant WF as route-issue.yml
    participant I as intake-github.ts
    participant D as intake.ts
    You->>GH: add label ai-route
    GH->>WF: issues labeled event
    WF->>I: run with event file
    I->>D: decide(issue)
    D->>D: scoreTicket, build work item, route
    D-->>I: decision and comment
    I->>GH: create or update one comment
```

A ticket does not say how big the diff will be, so intake assumes 30 changed lines (never Haiku) and counts the file paths named in the text. Intake uses the default config, not `model-router.config.json`.

## How routing works

```mermaid
flowchart TD
    W[Work item] --> B{blocked, or score under 5?}
    B -->|yes| H[ask-human]
    B -->|no| T{score under 8 and no plan?}
    T -->|yes| P[plan-first, planner on Sonnet]
    T -->|no| Z[Size rules: highest tier wins]
    Z --> K{risk path?}
    K -->|yes| U[one tier up, human approves plan]
    K -->|no| RUN[run on that tier]
    U --> RUN
```

- **Haiku:** readiness 8+, one file, under 30 changed lines.
- **Sonnet:** 2 to 5 files, 30+ lines, a thin ticket that has a plan, or an input prompt over 100k tokens (Haiku bills 5x above that).
- **Opus:** more than 5 files, a new module, a cross-cutting change, or a schema change.
- **Risk paths:** auth, payments, billing, migrations, CI workflows, Dockerfile/Makefile and dependency manifests.

`escalate(state)` is for an orchestrator to call mid-run. It moves up one tier after two failed test runs on the same error, an edit outside the plan's allowed files, or half the token budget spent with no passing test. A run already on Opus returns `stop`.

## Setup

Requires Node 22.18 or later (runs TypeScript directly, no build step).

```bash
git clone git@github.com:muaddiv/model-router.git
cd model-router
npm install
npm test
```

## Use it

### 1. Score a ticket

```bash
echo '{"title":"Rename retry flag","body":"Rename retryCount to maxRetries in src/http/client.ts"}' | node src/score.ts
```

This prints `readinessScore`, `blocked` and the five criteria. Add `--llm` to have Haiku grade it instead.

### 2. Route a work item

The score is not a full work item. Add the size yourself.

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

Required fields: `readinessScore` (0 to 10), `filesTouched`, `changedLines`. Optional: `hasPlan`, `blocked`, `paths`, `newModule`, `crossCutting`, `schemaChange`, `estimatedInputTokens`. A file path works in place of stdin.

A `model-router.config.json` in the working directory (or `--config <path>`) adds risk-path regexes and overrides token budgets:

```json
{ "riskPaths": ["^infra/"], "tokenBudget": { "opus": 3000000 } }
```

### 3. Route GitHub issues

1. The workflow `.github/workflows/route-issue.yml` must be on the default branch. In another repo, copy it together with `src/`.
2. Create a label named `ai-route` (Issues, Labels, New label).
3. Add the label to an issue. The router comments with the tier, or with questions if the ticket is too thin.

To preview a comment locally without posting, pass a saved `issues` event payload. Set `GITHUB_REPOSITORY=owner/repo` if the payload has no `repository`.

```bash
node src/intake-github.ts --dry-run event.json
```

### 4. Replay eval cases

```bash
node src/replay.ts
```

The bundled cases are synthetic and only exercise the harness. See [eval/README.md](eval/README.md) to build a real set.

## Why does scoring call Claude?

It does not have to. The default scorer (`readiness.ts`) is keyword rules with no model, and GitHub intake uses only that. `llm.ts` runs only for `score.ts --llm`, which grades a ticket by meaning, not by keywords.

The `claude` CLI is used so that no API key is needed. It is not free: calls count against your Claude plan (about $0.001 each at list price). It also needs a logged-in machine, so it will not work on a stock CI runner. If the CLI fails and `ANTHROPIC_API_KEY` is set, the API is used instead.

Set `MODEL_ROUTER_LLM=cli` or `api` to force a backend, and `CLAUDE_BIN` to pick a `claude` binary.

A free local model is possible but not built:

| Option | Cost | What it takes |
| --- | --- | --- |
| Keyword scorer (today's default) | Free | Nothing |
| [Ollama](https://ollama.com) running a Llama or Qwen model | Free, runs on your machine | Install Ollama, download a model (about 2 to 5 GB), add a `fetch` backend to `llm.ts`. No npm dependency |
| [node-llama-cpp](https://github.com/withcatai/node-llama-cpp) | Free, runs in the Node process | A native npm dependency plus a model download |

Ollama is the smaller change. How well a small local model grades this rubric is unknown, so compare it against Haiku on real tickets before switching.

## Verifying changes

A project skill drives the CLIs and library and writes evidence:

```bash
.claude/skills/verify-model-router/scripts/verify.sh
```

Needs `jq` and Node. Evidence goes to `.verify-evidence/` (gitignored).

## Roadmap

1. Real eval set (100 to 200 closed tickets with merged PRs) to calibrate thresholds.
2. Planner for thin tickets, then agent execution in a sandbox with token and time caps, and PR opening.
3. Linear intake, then Jira.
4. Haiku triage for ambiguous cases, then metrics (PR acceptance by tier, cost per merged PR, escalation rate).
