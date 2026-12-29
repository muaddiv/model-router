# CLI tier routing

## Sub-features

- Required work-item fields: `readinessScore` (0-10), `filesTouched`, `changedLines`. Optional: `hasPlan`, `blocked`, `paths`, `newModule`, `crossCutting`, `schemaChange`, `estimatedInputTokens`.
- Default flags: optional gates off. A blocked or thin ticket still `run`s. Haiku-sized work floors at Sonnet. Risk paths do not bump the tier.
- Size rules, highest tier wins: Sonnet if readiness < 8, files > 1, lines >= 30, or input tokens > 100k. Opus if files > 5, `newModule`, `crossCutting`, or `schemaChange`. Haiku only with `haikuRouting` on, readiness 8+, one file, under 30 lines.
- `askHuman` on: `blocked` or readiness < 5 -> `ask-human`. `planFirst` on: readiness < 8 and no plan -> `plan-first`. (`askHuman` runs first, so a score under 5 never reaches `plan-first`.)
- `riskTierBump` on: a risk path lifts Haiku to Sonnet. Sonnet stays Sonnet. Opus stays Opus. `humanPlanApproval` applies only when that flag is on.
- `model-router.config.json` or `--config` adds `riskPaths`, `tokenBudget`, `judgeOpusFiles`, `judgeOpusLines`.
- Bad JSON or fields: exit 2, one-line `error:` on stderr.

## How to get to it (user POV)

Pipe a work-item JSON into `node src/cli.ts`, or pass a file path. Flags: `MODEL_ROUTER_FLAGS=...` on the `node` process.

## Driving it with the CLI

```bash
echo '{"readinessScore":9,"filesTouched":6,"changedLines":10}' | node src/cli.ts
echo '{"readinessScore":9,"filesTouched":1,"changedLines":12}' | MODEL_ROUTER_FLAGS=haikuRouting node src/cli.ts
```

`verify.sh` cases: `flags-off-haiku-sized`, `haiku-on`, `sonnet-size`, `opus-files`, `opus-schema`, `flags-off-low`, `gate-low`, `gate-thin`, `risk-off`, `risk-on`, `bad-json`, `judgment-rejected`, `config-risk`, `judged-route`.

The CLI rejects `judgment`. Judged Opus (`needsPlan` and files >= 10 or lines >= 700) is checked with `route()` in `judged-route`, which is the same function intake and replay call.

## Gotchas

- Default Doctor signal is Sonnet, not Haiku.
- `judgment` on CLI input is an unknown field (exit 2).
- GitHub intake reads the same config file. See [github-intake.md](github-intake.md).
- Opus token budget 2M is a guess.
