# Risk-path tier bump

## Sub-features
Any path matching auth, payments, billing, migrations, CI workflows, Dockerfile/Makefile or dependency manifests raises the tier one step (flag `riskTierBump`) and sets `requiresHumanPlanApproval: true` (flag `humanPlanApproval`). Both flags are off by default; the reason names what a switched-off flag skipped. Opus stays opus.

## How to get to it (user POV)
Add `"paths": ["src/auth/login.ts"]` to the work item.

## Driving it with the CLI
`echo '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' | node src/cli.ts` gives sonnet and approval true with `MODEL_ROUTER_FLAGS=haikuRouting,riskTierBump,humanPlanApproval`; with no flags it gives sonnet (the haiku floor) and approval false.

## Gotchas
Built-in patterns live in `defaultConfig.riskPaths`. A `model-router.config.json` in the working directory (or `--config <path>`) adds regex sources under `riskPaths` and overrides `tokenBudget`; the built-ins always stay.
