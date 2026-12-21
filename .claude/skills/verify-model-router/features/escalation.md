# Mid-run escalation

## Sub-features
`escalate(state)` returns `continue`, `escalate` to the next tier, or `stop` (already on opus). Triggers: 2 same-error test failures, edit outside allowed files, or half the token budget with no passing test.

## How to get to it (user POV)
Library only; an orchestrator calls it between agent turns.

## Driving it with node
`node -e 'import("./src/router.ts").then(m=>console.log(JSON.stringify(m.escalate({tier:"haiku",sameErrorFailures:2,touchedOutsideAllowedFiles:false,tokensUsed:0,testsPassing:false}))))'` gives `{"action":"escalate","tier":"sonnet",...}`.

## Gotchas
No CLI exposes this, so there is no user-facing entry point to drive yet.
