# Eval cases

`cases.synthetic.json` is **synthetic**. The `minTier` labels are invented to exercise the harness (including deliberate under- and over-routes), not measured on real tickets. It proves the replay math, not the router's quality.

## Real cases

Build a real set from closed tickets that have a merged PR (the research report suggests 100 to 200, stratified by diff size). Each case:

```json
{
  "id": "PROJ-123",
  "workItem": { "readinessScore": 9, "filesTouched": 2, "changedLines": 40, "paths": ["src/a.ts"] },
  "minTier": "sonnet",
  "inputTokens": 80000,
  "outputTokens": 8000
}
```

- A `workItem` may also carry the judge's output as `judgment` (`type`, `effort`, `risk`, `confidence`, `gaps`, and optional scale fields `filesTouched`, `changedLines`, `needsPlan`). The router then picks the tier from it, and `Config.judgeFields` (`effort`, `effort+risk`, `full`) lets a replay ablate which fields count. The CLI does not accept `judgment`. Missing scale fields are treated as unknown, not big. Missing `needsPlan` counts as false. Judged Opus needs `needsPlan` and either `filesTouched` >= `judgeOpusFiles` (default 10) or `changedLines` >= `judgeOpusLines` (default 700). Those defaults are uncalibrated guesses in the judge's estimate units.
- `workItem` fields are the same as the CLI's. Take `filesTouched`, `changedLines` and `paths` from the merged PR's diff.
- `minTier` is the cheapest tier that passes the PR's tests. Get it by replaying the ticket on Haiku, then Sonnet, then Opus and keeping the first pass.
- Tokens come from a real run on `minTier`.

Keep a date-held-out slice of newer tickets so thresholds are never tuned on them.

```bash
node src/replay.ts eval/cases.synthetic.json
```

Reading the report: **under-routed** cases failed on the cheap tier and escalated (extra cost). **over-routed** cases passed on a tier that was more expensive than needed. Cases the router would not run (`ask-human`, `plan-first`) are excluded from cost. Cost compares against an all-Sonnet baseline that escalates to Opus only when Sonnet fails, and an oracle that always uses `minTier`.

## Judge Opus calibration (Carbon)

These tools measure the judge's scale estimates against merged Carbon diffs. They do **not** change `judgeOpusFiles`, `judgeOpusLines`, or routing. The what-if table is agreement with diff size, not whether Sonnet would pass. There is no `minTier` ground truth here.

Each case records `repo` as `owner/name`. A single-repo file whose cases omit `repo` loads with the file-level `repo`. A multi-repo file lists `repos` and every case must already carry `repo`; load does not inherit a file-level repo onto those cases.

Fetched issue text and diffs stay under `eval/data/`, which is gitignored. Do not commit dataset, cache, or calibration JSON.

### 1. Build the dataset

Read-only GitHub API. GraphQL requires a token. Set `GITHUB_TOKEN` or `GH_TOKEN` first. If neither is set, the builder tries `gh auth token` (needs a gh version that has that subcommand; 2.5.2 does not). Output that is not a token is ignored. The run fails immediately when no token is available.

```bash
export GITHUB_TOKEN=...   # or GH_TOKEN; required for GraphQL
node eval/build-dataset.ts --repo carbon-design-system/carbon --limit 150
```

`--repo owner/name` may be repeated. Duplicate `--repo` values are dropped, keeping first-seen order. An invalid `owner/name` exits 2. Defaults: `--repo carbon-design-system/carbon`, `--limit 150`. `--limit` is per repo. A single-repo build still writes `--out eval/data/<owner>__<name>.dataset.json` (slash in the repo name becomes `__`) and the same file shape as before, plus `filters`. A multi-repo build writes `repos` and omits the file-level `repo`. Re-running skips cases already in the output file, keyed by repo plus issue number. `--closed-after YYYY-MM-DD` keeps issues closed on or after that UTC day (inclusive), applies to every repo, and is unset by default. Recency is the only contamination guard, because no owner repos are used. Builds always skip a closing PR whose tests, docs, snapshots, or lockfiles are at least 70% of changed files (`docsOrTestsOnly`). Builds also skip a closing PR whose author login is on the dependency and release bot list (`depReleaseBot`): `dependabot` / `dependabot[bot]`, `renovate` / `renovate[bot]`, `greenkeeper` / `greenkeeper[bot]`, `snyk-bot`, `depfu` / `depfu[bot]`, `pyup-bot`, `release-please` / `release-please[bot]`, `changeset-bot`, `changesets-bot`, `semantic-release-bot`, `github-actions` / `github-actions[bot]`. GraphQL returns the login without `[bot]`; REST uses the suffix. Match is the exact login, not a `[bot]` suffix pattern, so Copilot and other agent accounts stay. `github-actions` is treated as a release bot: it can open other PRs, and a login skip also drops those, but merged issue closers from that account on the calibration repos are release or version work. Title and label dependency-bump skips stay. The PR author is read at build time (`author { login __typename }`) and is not written to the case or the file. Each new case records `botAuthored`: `true` when GraphQL `__typename` is `Bot` or the login ends in `[bot]`, otherwise `false`. Older files omit the field; load leaves it absent, which means unknown. Each new case also records `changedFiles: [{ path, additions, deletions }]` from the same PR files fetch as `changedPaths`, plus `filesComplete`. `filesComplete` is false when the listed files do not cover the PR's additions+deletions or changed-file count. After each repo the build logs bot-typed authors that were kept, by login. The per-repo limit keeps filling from the remaining eligible issues. New files record `filters: ["docsOrTestsOnly", "depReleaseBot", "botAuthored", "perFileLines"]`. `botAuthored` and `perFileLines` on that list are not skips; they mark that the file carries those per-case fields. Rebuilding into an existing `--out` file requires the same repo set, the same cutoff, and the same filters as that file; a missing `filters` field means none. A mismatch exits 2 and asks for a new `--out` path. Skip counts print per repo, plus a total, on a multi-repo run.

Linking: GraphQL `closedByPullRequestsReferences`. Unmerged closers are ignored; the issue is kept only when exactly one merged PR remains. Issues whose closing PR also closed another issue are skipped (`closingIssuesReferences`). A closer whose `repository.nameWithOwner` is not the issue repo is skipped as `crossRepoPr`. Dependency-bump PRs (by title or label), dependency and release bot PRs, mass-rename diffs, and mostly tests/docs/snapshots PRs are skipped. A files fetch failure is counted as `fetchError` and the run continues. Candidates are stratified by the closing PR's additions+deletions (`<30`, `30-199`, `200-999`, `1000+`) and taken round-robin, not newest-only. Progress is written to the output file after each case, and a progress line is printed every 10 cases. Rate-limit waits are logged and capped at 60 seconds.

A smoke run:

```bash
node eval/build-dataset.ts --limit 5
```

### 2. Run the judge and write the calibration report

Calibration calls the same judge and LLM backends as GitHub intake (`src/judge.ts`, `src/llm.ts`). It is behind the **`llmScoring`** flag, which is off by default. Backend kill switches (`llmBackend`, `claudeCliBackend`, `anthropicApiBackend`) still apply. `evalReplay` is not required.

By default the judge is called with no repo stats, so a model-router checkout is not described as if it were Carbon. Pass `--repo-stats-from /path/to/carbon` to measure that checkout. The report records which source was used. `--stats-dir` is accepted as an alias.

Judge replies are cached next to the dataset (`*.judge-cache.json`) so a rerun does not spend another model call for the same issue text. Cache entries are keyed by `repo#issueNumber` from each case. A hit still requires the stored ticket text to match. A legacy cache whose entries are keyed only by issue number is read as belonging to that cache file's `repo`; load does not rewrite the file. The next save writes the new key format. Lookups never serve an entry stored for a different repo. `--concurrency` defaults to 2. Individual judge failures are counted and skipped. The report title names every repo in a multi-repo file.

The newest 20% of cases by `closedAt`, pooled across repos, are holdout. The default report covers the other 80% only (`Train CV`), with up to 5 grouped folds that each hold whole repos out. Holdout metrics are written to stdout and JSON only with `--score-holdout`, which is meant to be run once. Accuracy metrics weight each case by 1 / (cases from its repo). The train split also gets rows per GitHub primary language (plus a React tag for mui), each next to the pool without it, and bot-authored against human-authored rows. The what-if threshold grid uses the train split only.

The bias gate compares each repo's median lines (baseline A), the judge (baseline B) and the judge scaled by one multiplier per size field, always fitted on other repos. It prints 95% bootstrap ranges over whole repos, and recall and precision for the largest 10% of each repo (`should be Opus`), with today's cutoffs and with cutoffs tuned on other repos. `--noise 20` judges 20 train cases a second time to set the noise floor; the multiplier beats noise when the low end of its lines gain is above that floor. Cutoffs are reported, never written.

Local run with the Claude CLI:

```bash
MODEL_ROUTER_FLAGS=llmScoring \
CLAUDE_BIN=/Users/khitabanand/.local/bin/claude \
node --env-file=.env eval/calibrate.ts eval/data/carbon-design-system__carbon.dataset.json --concurrency 2
```

If `.env` already sets `MODEL_ROUTER_FLAGS=llmScoring` and `CLAUDE_BIN`, this is enough:

```bash
CLAUDE_BIN=/Users/khitabanand/.local/bin/claude node --env-file=.env eval/calibrate.ts eval/data/carbon-design-system__carbon.dataset.json
```

Optional flags: `--score-holdout`, `--repo-stats-from /path/to/carbon`, `--cache path`, `--out path`. Markdown goes to stdout. JSON goes to `eval/data/<owner>__<name>.dataset.calibration.json` unless `--out` is set. Judge progress is printed every 10 cases. A single judge failure or timeout is counted and the run continues. Cache writes happen after each case.

The report covers:

- Distribution of actual files, lines (raw and excluding lockfiles/snapshots) and top-level dirs, plus where 15 files and 1000 lines fall. Distribution counts stay raw.
- Judge coverage and error vs filtered actuals (median absolute error, log-ratio error, Spearman, band confusion). File accuracy drops lockfiles, snapshots, `*.min.js`, `*.map`, and `dist/` from stored paths. Line accuracy uses per-file rows when they are present and complete, dropping the same generated files, and the no-tests view also drops test lines. Older or incomplete cases fall back to the stored excluding-lockfiles/snapshots totals, then raw. The report labels the line rows with the counts actually used and prints how many cases used each source. The main view keeps tests.
- `needsPlan` and effort vs actual size
- A what-if grid of file/line cutoffs and rule shapes, including the current all-three AND rule
