# model-router feature map

Routing surfaces only. Escalation, cost estimate, planner, sandbox, and PR opening are future work and are not mapped here.

Each feature file has: Sub-features, How to get to it (user POV), Driving it with the harness, Gotchas.

| Feature | File | Surface |
| --- | --- | --- |
| CLI tier routing | [cli-route.md](cli-route.md) | `src/cli.ts` |
| Keyword readiness score | [keyword-score.md](keyword-score.md) | `src/score.ts` |
| GitHub intake dry-run | [github-intake.md](github-intake.md) | `src/intake-github.ts --dry-run` |
| LLM judge | [llm-judge.md](llm-judge.md) | intake dry-run with `llmScoring`; stub or owner `CLAUDE_BIN` |
| Eval replay | [eval-replay.md](eval-replay.md) | `src/replay.ts` |
| Carbon dataset and calibrate | [carbon-calibrate.md](carbon-calibrate.md) | `eval/build-dataset.ts`, `eval/calibrate.ts` |
