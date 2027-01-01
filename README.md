# model-router

Picks the cheapest Claude tier (Haiku, Sonnet, or Opus) for a work item.

Input is a GitHub issue or a work item. The output is `run` on a tier. The tool does not run a coding agent.

Work in progress. Thresholds are starting guesses.

## What it does

The LLM judge (`src/judge.ts`) estimates the work. The router (`src/router.ts`) picks the tier from that judgment.

The judge is on by default, so intake sends the ticket text to a model (see [LLM backends](#llm-backends)). Turn it off with `MODEL_ROUTER_OFF=llmScoring`. When it is off or fails, the keyword scorer routes the ticket.

One model call returns type, effort, risk, confidence, gaps, and a scale estimate (`filesTouched`, `changedLines`, `needsPlan`).

## How a tier is chosen

These rules apply to a judged ticket.

```mermaid
flowchart TD
    Issue[GitHub issue] --> Judge[LLM judge]
    Judge --> Signals[type, effort, gaps, filesTouched, changedLines, needsPlan]
    Signals --> Router[Pick tier]
    Router --> Haiku[Haiku]
    Router --> Sonnet[Sonnet]
    Router --> Opus[Opus]
```

Highest matching tier wins.

| Signal | Tier |
| --- | --- |
| effort `xs` or `s` | Haiku only if risk is `low` and confidence is `high`. Otherwise Sonnet. |
| effort `m`, `l`, or `xl` | Sonnet, unless the Opus rule applies |
| any 3 of the 6 Opus signals below | Opus |
| risk `high` | Haiku moves to Sonnet. Sonnet stays Sonnet. |
| confidence `low` | no tier bump. Haiku still needs high confidence. |
| type `feature` or `refactor` | at least Sonnet |

A judged ticket goes to Opus when at least three of these agree:

- `needsPlan` is true
- effort is `l` or `xl`
- estimated files >= `judgeOpusFiles` (default 4)
- estimated lines >= `judgeOpusLines` (default 150)
- the judge listed 3 gaps, the most it may list
- type is not `bug`

The routing reason names the signals that agreed. The cutoffs are in the judge's estimate units, which run small. A missing field is not a signal. Risk and confidence cannot promote work to Opus.

On 216 training issues this rule sent 23 to Opus and 21 of them were large (10+ files or 700+ lines changed), out of 39 large. `needsPlan` alone sent 23 and 18 were large. Scored against the largest 10% of each repo instead, the two are level: 9 of 23 caught, against 10 for `needsPlan` alone. The rule was picked on those same issues, and all six signals come from one judge reply, so expect less on new tickets.

Risk paths (auth, payments, billing, migrations, CI workflows, Dockerfile, Makefile, lockfiles) lift Haiku to Sonnet only when `riskTierBump` is on. The bump leaves Sonnet and Opus unchanged.

Haiku also needs `haikuRouting` on. The flag is off by default, so the cheapest default tier is Sonnet.

### Config file

CLI and GitHub intake both parse `model-router.config.json` with `parseConfig`.

GitHub intake looks up the file in this order: `--config <path>`, then `MODEL_ROUTER_CONFIG`, then `./model-router.config.json` if it exists, then defaults.

The CLI looks up `--config <path>`, then `./model-router.config.json` if it exists, then defaults.

A missing default file means defaults. A bad config prints one `error:` line and exits 2.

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

### GitHub intake dry-run

The judge needs a model backend. See [LLM backends](#llm-backends). A missing backend means the judge cannot run.

```bash
node src/intake-github.ts --dry-run .claude/skills/verify-model-router/fixtures/event.json
```

Set `GITHUB_REPOSITORY=owner/repo` if the payload has no `repository`. Dry-run prints the comment and does not call `gh`. Intake comments the chosen tier. The workflow `.github/workflows/route-issue.yml` has not been run on GitHub.

### Route a work item

```bash
echo '{"readinessScore":9,"filesTouched":3,"changedLines":40,"paths":["src/auth/login.ts"]}' | node src/cli.ts
```

Default flags print `run` on `sonnet`. The reason notes that the risk-path bump is off.

Required fields are `readinessScore` (0 to 10), `filesTouched`, and `changedLines`. Optional fields are `hasPlan`, `blocked`, `paths`, `newModule`, `crossCutting`, `schemaChange`, and `estimatedInputTokens`. The CLI rejects a `judgment` field. Judged tiers come from GitHub intake.

`model-router.config.json` in the working directory, or `--config <path>`:

```json
{ "riskPaths": ["^infra/"], "tokenBudget": { "opus": 3000000 }, "judgeOpusFiles": 6, "judgeOpusLines": 200 }
```

GitHub intake reads the same file. Lookup order is in [Config file](#config-file).

## Feature flags

`haikuRouting` and `riskTierBump` are off by default. Kill switches are on by default.

Set opt-in flags with `MODEL_ROUTER_FLAGS=haikuRouting`. Turn a kill switch off with `MODEL_ROUTER_OFF=llmBackend`. ConfigCat boolean flags of the same names apply when `CONFIGCAT_SDK_KEY` is set. If ConfigCat is down, opt-in flags stay off. Kill switches stay on.

| Flag | When on |
| --- | --- |
| `haikuRouting` | Haiku is allowed. Off, the cheapest tier is Sonnet. |
| `riskTierBump` | A risk path lifts Haiku to Sonnet. Sonnet and Opus stay where they are. |

| Kill switch | Off means |
| --- | --- |
| `githubIntake` | Intake exits without routing or commenting. |
| `llmScoring` | No ticket text goes to a model. The keyword scorer routes. |
| `llmBackend` | Skip the OpenAI-compatible API. |
| `claudeCliBackend` | Skip the local `claude` CLI. |
| `anthropicApiBackend` | Skip the Anthropic API. |

## LLM backends

The judge and `eval/calibrate.ts` try backends in this order:

| Backend | Needs |
| --- | --- |
| OpenAI-compatible chat API | `LLM_API_KEY`, `LLM_BASE_URL` (without `/chat/completions`), `LLM_MODEL` |
| `claude` CLI (Haiku) | a logged-in `claude`, or `CLAUDE_BIN` pointing at it |
| Anthropic API (Haiku) | `ANTHROPIC_API_KEY` |

`MODEL_ROUTER_LLM=llm`, `cli`, or `api` forces one backend.

This repo's tests stub the backends. The judge has been run for real only on the owner's Mac via Claude CLI in dry-run.

## Calibration

`eval/build-dataset.ts` builds a read-only Carbon set (needs a GitHub token). `eval/calibrate.ts` runs the judge on that set. Neither tool changes thresholds.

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
npm test
npm run typecheck
.claude/skills/verify-model-router/scripts/verify.sh
npm run verify:routing
```

`verify.sh` needs `jq` and Node. Evidence goes to `.verify-evidence/` (gitignored). The skill drives the CLI, intake dry-run, the judge, and the Carbon tools. The judge uses a stub unless a real backend is present. See `.claude/skills/verify-model-router/SKILL.md`.

`npm run verify:routing` checks routing promises on the real `route`, `decide`, and intake config path. See `.claude/skills/verify-routing-formal/SKILL.md`. A pass does not prove the judge against a real model. A pass does not prove `.github/workflows/route-issue.yml` on GitHub.
