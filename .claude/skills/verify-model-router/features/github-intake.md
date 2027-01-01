# GitHub intake dry-run

## Sub-features

- `node src/intake-github.ts --dry-run event.json` reads an `issues` event, scores, routes, prints the comment.
- Without `--dry-run` the script calls `gh` to create or update one comment. Verification never does that.
- `githubIntake` off: exit 0, prints `githubIntake feature flag is off: skipping`, does not read the event file.
- Default intake uses keyword score, assumes 30 changed lines, counts paths named in the text.
- Intake reads the same config file as the CLI. Lookup: `--config <path>`, else `MODEL_ROUTER_CONFIG`, else `./model-router.config.json` if present, else defaults. A bad config exits 2 with one `error:` line.
- By default, a stub judgment of effort `l`, 4 files and `needsPlan` routes Opus with no config file (default `judgeOpusFiles` 4). The same judgment with `judgeOpusFiles: 10` stays Sonnet.
- Unknown size never routes to Haiku.

## How to get to it (user POV)

Save an `issues` labeled payload. Set `GITHUB_REPOSITORY=owner/repo` if the payload has no `repository`. Run with `--dry-run`.

## Driving it with the CLI

```bash
GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run .claude/skills/verify-model-router/fixtures/event.json
```

Observe skip: put a `gh` shim first on `PATH` that logs and exits 1. Dry-run must still print the comment and leave the log empty.

`verify.sh`: `intake-dry-run`, `kill-intake`, `intake-config-raised`, `intake-config-default`, `intake-config-bad`.

## Gotchas

- The workflow `.github/workflows/route-issue.yml` has not been run on GitHub from this repo's history as a verified production path. Dry-run is the local proof.
- Never pass a live event without `--dry-run` during verification.
- `MODEL_ROUTER_OFF=llmScoring`: comment has readiness table, no judge text.
- Run the config cases from a temp cwd. Do not write `model-router.config.json` into the repo root.
