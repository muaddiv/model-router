# Readiness gate and tier routing

## Sub-features
- Gates, both **off by default** behind feature flags: with `askHuman` on, `blocked` or readiness under 5 gives `ask-human`; with `planFirst` on, 5-7 without a plan gives `plan-first` (planner on sonnet). With a flag off the ticket is routed by size, readiness under 8 floors it at sonnet, and the reason names what the flag skipped (`askHuman flag off (would be ask-human: ...)`).
- Other flags, all **off by default**: `haikuRouting` (off floors Haiku-sized tickets at sonnet), `riskTierBump`, `humanPlanApproval`, `escalation`, `llmScoring`, `evalReplay`, `costEstimate`. Flags come from `MODEL_ROUTER_FLAGS=a,b` or ConfigCat (`CONFIGCAT_SDK_KEY`, boolean flags of the same names).
- Size tiers: 1 file under 30 lines and readiness 8+ is haiku; 2-5 files, 30+ lines, a plan with thin readiness, or input over 100k tokens is sonnet; over 5 files, new module, cross-cutting or schema change is opus. Highest tier wins.

## How to get to it (user POV)
Give the CLI a JSON work item (`readinessScore`, `filesTouched`, `changedLines`, optional flags) on stdin or as a file path.

## Driving it with the CLI
`echo '{"readinessScore":9,"filesTouched":6,"changedLines":10}' | node src/cli.ts` (opus). A one-file ticket gives sonnet until `MODEL_ROUTER_FLAGS=haikuRouting`. `verify.sh` runs the gate cases with `MODEL_ROUTER_FLAGS` set, the flags-off cases, and the tier and size cases.

## Gotchas
- `tokenBudget` for opus (2M) is a guess, not from the report.
- Bad input (invalid JSON, wrong types, missing or unknown fields) exits 2 with a one-line `error: ...` on stderr and no stack trace.
