# Keyword readiness score

## Sub-features

- `node src/score.ts [ticket.json]` scores `{title, body, repoLinked?}` on five criteria, 0-2 each.
- Any zero caps the total at 7. TBD or `repoLinked: false` sets `blocked`.
- `--llm` works unless `llmScoring` is switched off. Off: exit 2. On: calls a model backend. This skill drives `--llm` with the stub, not a real model.

## How to get to it (user POV)

Pass ticket JSON on stdin or as a file: `node src/score.ts ticket.json`.

## Driving it with the CLI

```bash
node src/score.ts .claude/skills/verify-model-router/fixtures/ticket-strong.json
echo '{"title":"Make it better","body":"The app feels slow"}' | node src/score.ts
```

`verify.sh`: `score-strong` (10), `score-vague` (<=3), `score-llm-flag-off`, `score-llm-stub`.

## Gotchas

- Keyword rules can be gamed. A bare filename counts as a path.
- Score is not a full work item. Intake assumes 30 changed lines.
- `--llm` with no backend fails (`claude` missing here). Intake judge failure falls back; `score.ts --llm` does not.
