# Risk-path tier bump

## Sub-features
Any path matching auth, payments, billing, migrations, CI workflows, Dockerfile/Makefile or dependency manifests raises the tier one step and sets `requiresHumanPlanApproval: true`. Opus stays opus.

## How to get to it (user POV)
Add `"paths": ["src/auth/login.ts"]` to the work item.

## Driving it with the CLI
`echo '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' | node src/cli.ts` gives sonnet, approval true.

## Gotchas
Built-in patterns live in `defaultConfig.riskPaths`. A `model-router.config.json` in the working directory (or `--config <path>`) adds regex sources under `riskPaths` and overrides `tokenBudget`; the built-ins always stay.
