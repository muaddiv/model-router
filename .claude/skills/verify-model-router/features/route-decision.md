# Readiness gate and tier routing

## Sub-features
- Gate: `blocked` or readiness under 5 gives `ask-human`; 5-7 without a plan gives `plan-first` (planner on sonnet).
- Size tiers: 1 file under 30 lines and readiness 8+ is haiku; 2-5 files, 30+ lines, a plan with thin readiness, or input over 100k tokens is sonnet; over 5 files, new module, cross-cutting or schema change is opus. Highest tier wins.

## How to get to it (user POV)
Give the CLI a JSON work item (`readinessScore`, `filesTouched`, `changedLines`, optional flags) on stdin or as a file path.

## Driving it with the CLI
`echo '{"readinessScore":9,"filesTouched":6,"changedLines":10}' | node src/cli.ts` (opus). `verify.sh` runs the gate, tier and size cases.

## Gotchas
- `tokenBudget` for opus (2M) is a guess, not from the report.
- Bad input (invalid JSON, wrong types, missing or unknown fields) exits 2 with a one-line `error: ...` on stderr and no stack trace.
