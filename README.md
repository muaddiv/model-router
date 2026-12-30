# model-router

Picks the cheapest Claude tier (Haiku, Sonnet, or Opus) for a work item.

Input is a scored ticket or a GitHub issue. Output is `run` on a tier, or, when those flags are on, `ask-human` or `plan-first`. The tool does not run a coding agent.

Work in progress. Thresholds are starting guesses.

## What it does

Two scorers feed one router (`src/router.ts`).

1. **Keyword rubric + size rules** (default). `src/readiness.ts` scores the ticket 0 to 10. Size comes from the work item, or from GitHub intake (named paths, 30 assumed changed lines).
2. **LLM judge** (`src/judge.ts`), behind flag `llmScoring` (off by default). One model call returns type, effort, risk, confidence, gaps, and a scale estimate (`filesTouched`, `changedLines`, `needsPlan`). The router picks the tier from that judgment.

If the judge fails, intake uses the keyword scorer and the comment says `Judge unavailable, used the keyword scorer.`

## How a tier is chosen

```mermaid
stateDiagram-v2
    [*] --> ReadWork
    ReadWork --> KeywordScore: LLM scoring off
    ReadWork --> CallJudge: LLM scoring on
    CallJudge --> JudgedSignals: judge reply valid
    CallJudge --> KeywordScore: judge failed
    KeywordScore --> ReadinessGates
    JudgedSignals --> ReadinessGates
    ReadinessGates --> AskHuman: ask-human on and blocked
    ReadinessGates --> PlanFirst: plan-first on and thin
    ReadinessGates --> PickTier: gates off or passed
    PickTier --> RiskBump: risk path and riskTierBump on
    PickTier --> RunHaiku: Haiku
    PickTier --> RunSonnet: Sonnet
    PickTier --> RunOpus: Opus
    RiskBump --> RunSonnet: Haiku lifted, or already Sonnet
    RiskBump --> RunOpus: already Opus
    AskHuman --> [*]
    PlanFirst --> [*]
    RunHaiku --> [*]
    RunSonnet --> [*]
    RunOpus --> [*]
```

Default flags skip Ask human and Plan first. Haiku also needs the Haiku routing flag. A risk path with `riskTierBump` on lifts Haiku to Sonnet. Sonnet and Opus stay where they are. A TLA+ model of this flow is in `docs/routing.tla`. TLC checked it: judged Opus implies a plan and a size cutoff; keyword Opus implies a size-rule Opus; low confidence alone never yields Opus; default flags never stop with ask-human or plan-first; judge failure falls back to the keyword scorer.

### Keyword size rules

Highest matching tier wins.

| Signal | Tier |
| --- | --- |
| readiness 8+, one file, under 30 lines, Haiku routing on | Haiku |
| readiness under 8, 2+ files, 30+ lines, or prompt over 100k tokens | Sonnet |
| more than 5 files, new module, cross-cutting change, or schema change | Opus |
| Haiku routing off | Haiku-sized work floors at Sonnet |

GitHub intake assumes 30 changed lines, so unknown size never routes to Haiku.

### Judged tier table

Highest matching tier wins. From the judge Opus rule in #17.

| Signal | Tier |
| --- | --- |
| effort `xs` or `s` | Haiku only if risk is `low` and confidence is `high`; otherwise Sonnet |
| effort `m`, `l`, or `xl` | Sonnet, unless the big-task rule applies |
| `needsPlan` **and** (est. files >= `judgeOpusFiles` 10 **or** est. lines >= `judgeOpusLines` 700) | Opus |
| a plan without either size cutoff, or a size cutoff without a plan | Sonnet |
| risk `high` | Haiku moves to Sonnet; Sonnet stays Sonnet |
| confidence `low` | no tier bump; Haiku still needs high confidence |
| type `feature` or `refactor` | at least Sonnet |

Those file and line cutoffs are in the judge's estimate units. Missing scale fields never count as big. Missing `needsPlan` counts as false. Risk and confidence cannot promote work to Opus.

A `needs_decision` gap stops with ask-human when `askHuman` is on. Low confidence, any gap, or `needsPlan` stops with plan-first when `planFirst` is on.

Risk paths (auth, payments, billing, migrations, CI workflows, Dockerfile/Makefile, lockfiles) lift Haiku to Sonnet only when `riskTierBump` is on. The bump leaves Sonnet and Opus unchanged. Those paths need plan approval only when `humanPlanApproval` is on.

### Config file

CLI and GitHub intake both parse `model-router.config.json` with `parseConfig`. Intake looks up the file in this order: `--config <path>`, else `MODEL_ROUTER_CONFIG`, else `./model-router.config.json` if it exists, else defaults. A missing default file means defaults. A bad config prints one `error:` line and exits 2.

## Setup

Node 22.18 or later. TypeScript runs directly. No build step.

```bash
git clone git@github.com:muaddiv/model-router.git
cd model-router
npm install
npm test
```

Node does not load `.env`. Pass flags in the environment, or run `node --env-file=.env ...`.

## Use it

### Score a ticket

```bash
echo '{"title":"Rename retry flag","body":"Rename retryCount to maxRetries in src/http/client.ts"}' | node src/score.ts
```

`--llm` needs `llmScoring` and a model backend.

### Route a work item

```bash
echo '{"readinessScore":9,"filesTouched":3,"changedLines":40,"paths":["src/auth/login.ts"]}' | node src/cli.ts
```

Default flags print `run` on `sonnet`. The reason notes that the risk-path bump is off.

Required fields: `readinessScore` (0 to 10), `filesTouched`, `changedLines`. Optional: `hasPlan`, `blocked`, `paths`, `newModule`, `crossCutting`, `schemaChange`, `estimatedInputTokens`. The CLI rejects a `judgment` field.

`model-router.config.json` in the working directory, or `--config <path>`:

```json
{ "riskPaths": ["^infra/"], "tokenBudget": { "opus": 3000000 }, "judgeOpusFiles": 10, "judgeOpusLines": 700 }
```

GitHub intake reads the same file. Lookup order is in [Config file](#config-file).

### GitHub intake dry-run

```bash
node src/intake-github.ts --dry-run event.json
```

Set `GITHUB_REPOSITORY=owner/repo` if the payload has no `repository`. Dry-run prints the comment and does not call `gh`. The workflow `.github/workflows/route-issue.yml` has not been run on GitHub.

### Replay eval cases

```bash
MODEL_ROUTER_FLAGS=evalReplay node src/replay.ts
```

`eval/cases.synthetic.json` is synthetic. It exercises the harness. See [eval/README.md](eval/README.md).

## Feature flags

Optional flags are **off** by default. Kill switches are **on** by default.

Set opt-in flags with `MODEL_ROUTER_FLAGS=haikuRouting,llmScoring`. Turn a kill switch off with `MODEL_ROUTER_OFF=llmBackend`. ConfigCat boolean flags of the same names apply when `CONFIGCAT_SDK_KEY` is set. If ConfigCat is down, opt-in flags stay off and kill switches stay on.

| Flag | When on |
| --- | --- |
| `askHuman` | Blocked or readiness under 5 stops with `ask-human`. |
| `planFirst` | Thin readiness and no plan stops with `plan-first`. |
| `haikuRouting` | Haiku is allowed. Off, the cheapest tier is Sonnet. |
| `riskTierBump` | A risk path lifts Haiku to Sonnet. Sonnet and Opus stay where they are. |
| `humanPlanApproval` | A risk path needs a human to approve the plan. |
| `llmScoring` | `score.ts --llm` and the intake judge may call a model. |
| `evalReplay` | `replay.ts` runs. |
| `costEstimate` | `replay.ts` prints dollar cost lines. |
| `escalation` | `escalate()` may move a failing run up a tier. Nothing calls it yet. |

| Kill switch | Off means |
| --- | --- |
| `githubIntake` | Intake exits without scoring or commenting. |
| `llmBackend` | Skip the OpenAI-compatible API. |
| `claudeCliBackend` | Skip the local `claude` CLI. |
| `anthropicApiBackend` | Skip the Anthropic API. |

## LLM backends

Used by `score.ts --llm`, the judge, and `eval/calibrate.ts`. Tried in order:

| Backend | Needs |
| --- | --- |
| OpenAI-compatible chat API | `LLM_API_KEY`, `LLM_BASE_URL` (without `/chat/completions`), `LLM_MODEL` |
| `claude` CLI (Haiku) | a logged-in `claude`, or `CLAUDE_BIN` pointing at it |
| Anthropic API (Haiku) | `ANTHROPIC_API_KEY` |

`MODEL_ROUTER_LLM=llm`, `cli`, or `api` forces one backend. If every backend fails, `score.ts --llm` exits with an error. Intake falls back to the keyword scorer.

This repo's tests stub the backends. The judge has been run for real only on the owner's Mac via Claude CLI in dry-run.

## Calibration

`eval/build-dataset.ts` builds a read-only Carbon set (needs a GitHub token). `eval/calibrate.ts` runs the judge on that set (`llmScoring` on). Neither tool changes thresholds.

One 150-issue Carbon sample, stratified by diff size. The first run left 15/150 judge calls failed. After the parser fix in #17, the owner's Mac rerun judged all 150 with 0 failures. Final numbers below are the train split (`n=120`).

- The judge ranks size reasonably. Spearman 0.74 for lines and 0.62 for files.
- Median `|ln ratio|` for lines is about 1.58, so roughly a 5x underestimate.
- `needsPlan` and (`files >= 10` or `lines >= 700`) routed 13.3% to Opus, caught 4/6 of the largest 5%, and 7/12 of the largest 10%.
- The old all-three AND rule (`files >= 15` and `lines >= 1000` and `needsPlan`) routed 2.5% and caught 2/6 of the largest diffs.
- The sample is stratified, so big PRs are overrepresented.
- There is no `minTier` ground truth. This measures agreement with diff size, not whether Haiku, Sonnet, or Opus would pass.
- Thresholds remain uncalibrated.

## Verification

```bash
.claude/skills/verify-model-router/scripts/verify.sh
```

Needs `jq` and Node. Evidence goes to `.verify-evidence/` (gitignored). The skill drives the CLI, scorer, intake dry-run, judge (stub unless a real backend is present), replay, and Carbon tools. See `.claude/skills/verify-model-router/SKILL.md`.

Formal routing checks on the real `route`, `decide`, and intake config path: `npm run verify:routing`. See `.claude/skills/verify-routing-formal/SKILL.md`.

## Future work

- Planner for thin tickets
- Sandbox runner agent, needed for real `minTier` labels and for escalation in practice
- PR opening
- Linear and Jira intake
- Posting comments from the workflow in production
- Escalation wiring
- Making the judge the default and removing the keyword scorer (planned next)
- Cost estimate as a user-facing feature
- Haiku triage, local scoring models, ConfigCat on a real product config
