# Carbon dataset and calibrate

## Sub-features

- `eval/build-dataset.ts` reads GitHub GraphQL (read-only) and writes `eval/data/` (gitignored). Default repo `carbon-design-system/carbon`, limit 150, stratified by diff size.
- Needs `GITHUB_TOKEN` or `GH_TOKEN`, or `gh auth token`.
- `eval/calibrate.ts` runs the judge on a dataset. Needs `llmScoring` and a backend. Does not change routing thresholds.
- Report compares judge scale estimates to merged diffs. No `minTier` ground truth.

## How to get to it (user POV)

```bash
export GITHUB_TOKEN=...
node eval/build-dataset.ts --repo carbon-design-system/carbon --limit 150
MODEL_ROUTER_FLAGS=llmScoring CLAUDE_BIN=/path/to/claude node --env-file=.env eval/calibrate.ts eval/data/carbon-design-system__carbon.dataset.json
```

## Driving it with the CLI

`verify.sh`:

- `calibrate-flag-off`
- `calibrate-stub`: 2-case fixture + stub LLM (harness proof, not Carbon quality)
- `dataset-smoke`: `--limit 1` when a GitHub token is available; otherwise `UNREACHABLE`
- `calibrate-real-carbon`: `UNREACHABLE` here (needs the 150-issue set and a real judge)

Write smoke output under the evidence dir, never commit `eval/data/`.

## Gotchas

- Network and model dependent. Document the prerequisite; do not invent a calibration run.
- Published rerun (owner Mac, Claude CLI, 150/150 judged): train split n=120, Spearman lines 0.74 files 0.62, lines median `|ln ratio|` ~1.58 (~5x underestimate). Current Opus rule routed 13.3% and caught 4/6 of the largest 5% and 7/12 of the largest 10%. Sample is stratified, so big PRs are overrepresented. No `minTier`. Thresholds remain uncalibrated against pass/fail.
- `evalReplay` is not required for calibrate.
