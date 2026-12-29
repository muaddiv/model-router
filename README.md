# model-router

Picks the cheapest Claude tier (Haiku, Sonnet or Opus) that can do a work item, based on its size and risk. **Work in progress.** It scores and routes a ticket and comments on GitHub issues. It does not run a coding agent or open PRs.

It is the router piece of a planned ticket-to-PR pipeline. The design and policy come from an internal research report. The thresholds are starting guesses, not measured values.

## Status

| Piece | State |
| --- | --- |
| Rule-based router, Sonnet and Opus by size (`src/router.ts`) | Done. This is the focus: score a ticket, route it to a model |
| Feature flags (`src/flags.ts`), env or ConfigCat | Done. The ConfigCat path was checked against a tutorial config only, not your own flags |
| Ask-a-human gate (flag `askHuman`) | Built, **off by default** |
| Plan-first gate (flag `planFirst`) | Built, **off by default**. The planner itself is not built |
| Haiku routing (flag `haikuRouting`) | Built, **off by default**. Off, the cheapest tier is Sonnet |
| Risk-path tier bump (flag `riskTierBump`) and plan approval (flag `humanPlanApproval`) | Built, **off by default** |
| Input validation and repo config file (`src/cli.ts`) | Done, `cli.ts` only |
| Readiness scorer, keyword heuristics (`src/score.ts`) | Done |
| Readiness scorer, LLM (`src/score.ts --llm`, flag `llmScoring`) | Done, **off by default**. Any OpenAI-compatible API (you set the key, URL and model), the `claude` CLI or the Anthropic API. The API paths are only tested with stubs |
| LLM judge in intake (`src/judge.ts`, flag `llmScoring`) | Built, **off by default**. One model call returns type, effort, risk, confidence, gaps and a scale estimate (files, lines, needsPlan), and the router picks the tier from them. This repo's tests use stubs. A separate 150-issue Carbon sample was judged with a real Claude CLI on the owner's machine; that sample measures agreement with diff size only. See [How the judge works](#how-the-judge-works) |
| GitHub Issues intake and workflow | Done. The workflow has not yet run on GitHub, and its new install and secret steps are untested there |
| Eval replay harness (`src/replay.ts`, flag `evalReplay`, cost lines behind `costEstimate`) | Done, **off by default**, with **synthetic** cases only |
| Judge calibration (`eval/calibrate.ts`, flag `llmScoring`) | Dataset builder plus a report of judge scale estimates vs merged Carbon diffs. Does not change thresholds |
| Escalation rules (`escalate`, flag `escalation`) and cost estimate (`estimateCostUsd`) | Library functions. `escalate` is off by default and nothing calls it yet |
| Planner for thin tickets | Not built |
| Haiku triage for ambiguous routes | Not built |
| Linear and Jira intake | Not built |
| Agent execution in a sandbox and PR opening | Not built |
| Real eval set from closed tickets | Dataset builder and judge calibration report (`eval/build-dataset.ts`, `eval/calibrate.ts`). Thresholds still uncalibrated. `minTier` replay labels are not built |
| Local model for scoring (Ollama) | Not built. A free hosted API was used instead, see [Why does scoring call a model?](#why-does-scoring-call-a-model) |

Thresholds have not been calibrated on real tickets, and the Haiku-versus-Sonnet quality gap is unmeasured. The Opus token budget (2M) is a guess.

## Architecture

### The planned pipeline

Solid boxes are on today. Dashed boxes are off or not built: every optional piece (the ask-a-human and plan-first gates, Haiku routing, the risk-path bump and plan approval, escalation, LLM scoring, the eval replay) sits behind a feature flag that defaults to off, and the planner, agent and PR steps are not built. With the flags off, the tool scores a ticket and routes it to a model.

```mermaid
flowchart LR
    T[Ticket] --> S[Readiness score]
    S --> R[Router]
    R -.->|plan-first, flag planFirst| P[Planner]
    P -.-> R
    R -->|run on a tier| A[Coding agent in a sandbox]
    R -.->|ask-human, flag askHuman| H[Questions on the ticket]
    A -.->|tests fail| E[escalate]
    E -.-> A
    A -.-> PR[Pull request, human review]
    classDef todo stroke-dasharray: 5 5
    class P,H,A,PR todo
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
    llm -.->|OpenAI-compatible API if keyed, else claude CLI, else Anthropic API| claude[(Model)]
```

| Component | What it does |
| --- | --- |
| `router.ts` | The core. `route()` turns a work item into `ask-human`, `plan-first` or `run` with a tier and token budget. Also `escalate()` and `estimateCostUsd()`. Pure functions, no I/O. |
| `validate.ts` | Checks untrusted JSON (work item and config) and reports every problem at once. |
| `cli.ts` | Reads a work item and optional config, validates, routes, prints JSON. Bad input exits 2. |
| `readiness.ts` | Scores a ticket's title and body on five criteria, 0 to 2 each, with keyword rules. Free and repeatable. |
| `llm-readiness.ts` | Same rubric, graded by a model. Validates the reply and blocks on a TBD marker whatever the model says. |
| `llm.ts` | Sends one prompt to a model: an OpenAI-compatible API if `LLM_API_KEY` is set, then the local `claude` CLI, then the Anthropic API if keyed. Used by `llm-readiness.ts` and the judge. |
| `score.ts` | CLI for scoring a ticket, heuristic or `--llm`. |
| `intake.ts` | Turns a GitHub issue into a score, a work item, a decision and a comment. No model call unless `llmScoring` is on, then it asks the judge first. |
| `judge.ts`, `repo-stats.ts` | The LLM judge (prompt, strict reply check, quote check) and cheap repo size stats from `git`. Used only with `llmScoring`. |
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
    W[Work item] --> B{flag askHuman on, and blocked or score under 5?}
    B -->|yes| H[ask-human]
    B -->|no| T{flag planFirst on, and score under 8 with no plan?}
    T -->|yes| P[plan-first, planner on Sonnet]
    T -->|no| Z[Size rules: highest tier wins]
    Z --> K{risk path and flag riskTierBump on?}
    K -->|yes| U[one tier up]
    K -->|no| F{Haiku and flag haikuRouting off?}
    U --> F
    F -->|yes| S[floor at Sonnet]
    F -->|no| RUN[run on that tier]
    S --> RUN
```

The gates and the other optional rules are off by default (see [Feature flags](#feature-flags)). With a gate off, the ticket is not stopped. Size rules route it, a readiness under 8 floors it at Sonnet, and the reason says what the flag skipped, for example `askHuman flag off (would be ask-human: readiness 3 < 5)`.

- **Haiku** (only with flag `haikuRouting` on): readiness 8+, one file, under 30 changed lines. With the flag off these tickets go to Sonnet.
- **Sonnet:** 2 to 5 files, 30+ lines, a thin ticket (readiness under 8), or an input prompt over 100k tokens (Haiku bills 5x above that).
- **Opus:** more than 5 files, a new module, a cross-cutting change, or a schema change.
- **Risk paths:** auth, payments, billing, migrations, CI workflows, Dockerfile/Makefile and dependency manifests. With `riskTierBump` on they move the ticket one tier up. With `humanPlanApproval` on they also need a human to approve the plan. Both are off by default, and the reason names what a switched-off flag skipped.

`escalate(state)` is for an orchestrator to call mid-run, and does nothing (always `continue`) unless the `escalation` flag is on. It moves up one tier after two failed test runs on the same error, an edit outside the plan's allowed files, or half the token budget spent with no passing test. A run already on Opus returns `stop`.

## Setup

Requires Node 22.18 or later (runs TypeScript directly, no build step). `npm install` is only needed for the tests and for ConfigCat; scoring and routing run without it.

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

This prints `readinessScore`, `blocked` and the five criteria. Add `--llm` (needs the `llmScoring` flag) to have a model grade it instead (see [Why does scoring call a model?](#why-does-scoring-call-a-model)).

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

A `model-router.config.json` in the working directory (or `--config <path>`) adds risk-path regexes, overrides token budgets, and can change the judged Opus file and line thresholds (`judgeOpusFiles` default 10, `judgeOpusLines` default 700). Those two numbers are **uncalibrated guesses**, in the judge's own estimate units. GitHub intake still uses the default config, not this file.

```json
{ "riskPaths": ["^infra/"], "tokenBudget": { "opus": 3000000 }, "judgeOpusFiles": 10, "judgeOpusLines": 700 }
```

### 3. Route GitHub issues

1. The workflow `.github/workflows/route-issue.yml` must be on the default branch. In another repo, copy it together with `src/`.
2. Create a label named `ai-route` (Issues, Labels, New label).
3. Add the label to an issue. The router comments with the readiness score and the tier. With the `askHuman` flag on, a ticket that is too thin gets questions instead.

To preview a comment locally without posting, pass a saved `issues` event payload. Set `GITHUB_REPOSITORY=owner/repo` if the payload has no `repository`.

```bash
node src/intake-github.ts --dry-run event.json
```

### 4. Replay eval cases

```bash
MODEL_ROUTER_FLAGS=evalReplay,costEstimate node src/replay.ts
```

The bundled cases are synthetic and only exercise the harness. See [eval/README.md](eval/README.md) to build a Carbon dataset and run the judge calibration report.

## Feature flags

Optional features are behind flags that are **off by default**. The core also has [kill switches](#kill-switches) that are **on by default**:

| Flag | When on |
| --- | --- |
| `askHuman` | A blocked ticket or a readiness under 5 stops with `ask-human`, and the GitHub comment lists clarifying questions. |
| `planFirst` | A ticket with readiness 5 to 7 and no plan gets `plan-first`. There is no planner yet, so this is for later. |
| `haikuRouting` | Tickets may route to Haiku. Off, the cheapest tier is Sonnet. |
| `riskTierBump` | A risk path moves the ticket one tier up. |
| `humanPlanApproval` | A risk path needs a human to approve the plan (`requiresHumanPlanApproval`, and a line in the GitHub comment). |
| `escalation` | `escalate()` moves a failing run up a tier. Off, it always returns `continue`. |
| `llmScoring` | `score.ts --llm` may send the ticket to an LLM, and GitHub intake uses the LLM judge ([How the judge works](#how-the-judge-works)). Off, `--llm` exits with an error and intake uses the keyword scorer. |
| `evalReplay` | `replay.ts` runs. Off, it exits with an error. |
| `costEstimate` | `replay.ts` prints the dollar cost lines. |

### Kill switches

Four more flags work the other way round: they are **on by default** and you turn them off to stop something that is running, for example while you fix a broken backend.

| Switch | Off means |
| --- | --- |
| `githubIntake` | The GitHub workflow exits without scoring or commenting on issues. |
| `llmBackend` | LLM scoring skips the OpenAI-compatible API backend. |
| `claudeCliBackend` | LLM scoring skips the local `claude` CLI. |
| `anthropicApiBackend` | LLM scoring skips the Anthropic API. |

A switch goes off when `MODEL_ROUTER_OFF=llmBackend` lists it or its ConfigCat flag is false. A missing, mistyped or unreachable flag leaves it on, so a ConfigCat outage never stops the core. With `MODEL_ROUTER_LLM=llm` forced and `llmBackend` off, scoring fails with a clear message instead of silently using another backend.

### How an opt-in flag is read

An opt-in flag (the first table) is on when either of these says so, and off otherwise:

1. **Local override.** `MODEL_ROUTER_FLAGS=haikuRouting,riskTierBump` turns the listed flags on. Use it to try a gate or to run the tests.
2. **ConfigCat.** A boolean flag of the same name set to true, read when `CONFIGCAT_SDK_KEY` is set.

If ConfigCat cannot be reached, a warning is printed and opt-in flags stay off while kill switches stay on, so scoring never stops because the flag service is down. A flag of the wrong type (a text or number flag) is ignored.

### Set up ConfigCat

1. Sign up at [configcat.com](https://configcat.com) (free plan) and create a product, then a config.
2. Add one **boolean** feature flag per row of the first table (`askHuman`, `planFirst`, `haikuRouting`, and so on), all off, and one per kill switch, all **on**. Keys must match exactly. A flag you skip keeps its default: opt-in flags stay off and kill switches stay on.
3. Copy the SDK key from the environment you want to read (for example Test or Production) and set it:

```bash
export CONFIGCAT_SDK_KEY='configcat-sdk-1/...'
node src/cli.ts work-item.json
```

4. For the GitHub workflow, add the SDK key as a repository secret named `CONFIGCAT_SDK_KEY` (Settings, Secrets and variables, Actions). The workflow already passes it and runs `npm ci --omit=dev`. Without the secret, opt-in flags stay off and kill switches stay on.

Toggling a flag in the ConfigCat dashboard takes effect on the next run. Nothing is cached between runs. ConfigCat's SDK logs an error line for any flag key it cannot find, which is how a misspelled key shows up.

Do not use the SDK key from the ConfigCat tutorial page. That config only holds a demo flag.

## Why does scoring call a model?

It does not have to. The default scorer (`readiness.ts`) is keyword rules with no model, and GitHub intake uses only that unless `llmScoring` is on. `llm.ts` runs for `score.ts --llm` and for the [judge](#how-the-judge-works), which grade a ticket by meaning, not by keywords.

`--llm` tries these backends in order and uses the first that works:

| Backend | Cost | Needs | Notes |
| --- | --- | --- | --- |
| Any OpenAI-compatible chat API | Depends on the provider | `LLM_API_KEY`, `LLM_BASE_URL` (up to but not including `/chat/completions`) and `LLM_MODEL` | Works on CI. Free tiers usually have tight rate limits, so a 429 falls through to the next backend |
| `claude` CLI (Haiku) | Counts against your Claude plan, about $0.001 a call | A logged-in `claude` on the machine | Will not work on a stock CI runner |
| Anthropic API (Haiku) | Paid | `ANTHROPIC_API_KEY` | Used only when keyed |

The API backends are skipped when their key is unset. If one fails, for example a 429, the next one runs. If all fail, the first error is shown.

```bash
export LLM_API_KEY=...
export LLM_BASE_URL=https://your-provider.example/v1   # whichever OpenAI-compatible provider you use
export LLM_MODEL=...                                   # that provider's model name
node src/score.ts --llm ticket.json
```

Set `MODEL_ROUTER_LLM=llm`, `cli` or `api` to force one backend, and `CLAUDE_BIN` to pick a `claude` binary.

The ticket text is sent to whichever provider answers. Do not score tickets you cannot share with your LLM provider or Anthropic. The request uses the OpenAI chat format with `temperature: 0`, `max_completion_tokens: 1500` and `reasoning_effort: "low"`. A provider or model that rejects any of those fails the call, and the chain moves on.

A local model (Ollama or node-llama-cpp) is possible but not built. A free hosted API was simpler: no install, no 2 to 5 GB download, and it runs on CI. How well your chosen model grades this rubric against Haiku is unmeasured, so compare them on real tickets before trusting the scores.

## Verifying changes

A project skill drives the CLIs and library and writes evidence:

```bash
.claude/skills/verify-model-router/scripts/verify.sh
```

Needs `jq` and Node. Evidence goes to `.verify-evidence/` (gitignored).

## How the judge works

With the `llmScoring` flag **off** (the default) nothing here runs and intake behaves as described above. With it on, `intake-github.ts` does this for each labelled issue:

1. `repoStats` runs `git ls-files` and `git grep -I -c` in the checkout (no model tokens, 5 second cap) and returns file, line and package counts plus the top 3 languages. If git fails, the judge goes without them.
2. One model call (the OpenAI-compatible API first, see [Why does scoring call a model?](#why-does-scoring-call-a-model)) returns compact JSON: `type`, `effort` (`xs` to `xl`), `risk`, `confidence`, `gaps` (each `discoverable` or `needs_decision`), a scale estimate (`filesTouched`, `changedLines`, `needsPlan`), up to two `evidence` quotes and a short `reasoning`. The parser accepts a fenced or prose-wrapped object, normalizes near-miss enums such as risk `medium` to `elevated`, and drops a missing or unusable scale field. A rejected reply records which field failed and a truncated raw reply. Ticket text cannot close the prompt's data blocks, and the prompt tells the model to treat the ticket as data.
3. Any `evidence` quote that is not in the ticket (case and whitespace ignored) is dropped. If none are left, confidence goes down one step.
4. `route()` reads the judgment instead of the size rules. The highest tier wins:

| Signal | Tier |
| --- | --- |
| effort `xs` or `s` | Haiku, only if risk is `low` and confidence is `high`; otherwise Sonnet |
| effort `m`, `l` or `xl` | Sonnet, unless the big-task rule below applies |
| `needsPlan` **and** (expected `filesTouched` >= `judgeOpusFiles`, default 10, **or** expected `changedLines` >= `judgeOpusLines`, default 700) | Opus |
| a plan without either size cutoff, or a size cutoff without a plan | Sonnet |
| risk `high` | Haiku moves to Sonnet; Sonnet stays Sonnet |
| confidence `low` | no tier bump; Haiku still needs high confidence |
| type `feature` or `refactor` | at least Sonnet |

The file and line defaults (10 and 700) are **uncalibrated guesses** against model pass/fail. They are in the judge's estimate units: on one 150-issue Carbon sample the judge underestimated changed lines by about 5x, so 700 estimated lines is roughly 1000+ actual lines. Missing scale fields never count as big. Missing `needsPlan` counts as false. Risk and confidence cannot promote work to Opus.

Risk-path and `haikuRouting` rules still apply after the table. A `needs_decision` gap marks the ticket blocked, so it stops with `ask-human` when `askHuman` is on. Low confidence, any gap, or `needsPlan` stops it with `plan-first` when `planFirst` is on. `readinessScore` on a judged item is a placeholder derived from confidence, kept only for the comment and eval files.

If the judge fails for any reason (backend error, rate limit, truncated or invalid reply), intake uses the keyword scorer exactly as before and the comment says `Judge unavailable, used the keyword scorer.` The workflow passes the repository secret `LLM_API_KEY` and the repository variables `LLM_BASE_URL` and `LLM_MODEL`. All three must be set. Replay can ablate the inputs with the config field `judgeFields` (`effort`, `effort+risk` or `full`).

**Calibration sample, not pass/fail.** One 150-issue Carbon sample, stratified by diff size, with no `minTier` ground truth, measured agreement with diff size only. The judge ranked size reasonably (Spearman 0.72 for lines, 0.58 for files) but underestimated line counts by about 5x (median `|ln ratio|` 1.585). Of 28 actual 1000+ line PRs it predicted 1000+ for 2, and 200-999 for 17. The previous rule (`files >= 15` and `lines >= 1000` and `needsPlan`) routed 1.7% to Opus and caught 2 of the 6 largest diffs. `needsPlan` and (`files >= 10` or `lines >= 700`) routed 9.2% on the train split and caught 4/6 of the largest 5% and 6/12 of the largest 10%. 15 of 150 judge calls (10%) failed with no judgment; the raw replies were not kept. Those cutoffs remain uncalibrated against whether Sonnet or Opus would pass. This repo's tests still use stubs.

## Roadmap

1. Real eval set (100 to 200 closed tickets with merged PRs) to calibrate thresholds. The Carbon dataset builder and judge calibration report are in `eval/`; `minTier` labels from real runs are still missing.
2. Planner for thin tickets, then agent execution in a sandbox with token and time caps, and PR opening.
3. Linear intake, then Jira.
4. Haiku triage for ambiguous cases, then metrics (PR acceptance by tier, cost per merged PR, escalation rate).
