# GitHub intake dry-run

## Sub-features

- `node src/intake-github.ts --dry-run event.json` reads an `issues` event, scores, routes, prints the comment.
- Without `--dry-run` the script calls `gh` to create or update one comment. Verification never does that.
- `githubIntake` off: exit 0, prints `githubIntake feature flag is off: skipping`, does not read the event file.
- Default intake uses keyword score, assumes 30 changed lines, counts paths named in the text, uses `defaultConfig` (not `model-router.config.json`).
- Unknown size never routes to Haiku.

## How to get to it (user POV)

Save an `issues` labeled payload. Set `GITHUB_REPOSITORY=owner/repo` if the payload has no `repository`. Run with `--dry-run`.

## Driving it with the CLI

```bash
GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run .claude/skills/verify-model-router/fixtures/event.json
```

Observe skip: put a `gh` shim first on `PATH` that logs and exits 1. Dry-run must still print the comment and leave the log empty.

`verify.sh`: `intake-dry-run`, `kill-intake`.

## Gotchas

- The workflow `.github/workflows/route-issue.yml` has not been run on GitHub from this repo's history as a verified production path. Dry-run is the local proof.
- Never pass a live event without `--dry-run` during verification.
- `llmScoring` off: comment has readiness table, no judge text.
