# Mid-run escalation

## Sub-features
`escalate(state, cfg)` returns `continue` unless `cfg.flags.escalation` is on (off by default). Otherwise it returns `continue`, `escalate` to the next tier, or `stop` (already on opus). Triggers: 2 same-error test failures, edit outside allowed files, or half the token budget with no passing test.

## How to get to it (user POV)
Library only; an orchestrator calls it between agent turns.

## Driving it with node
pass `{...m.defaultConfig,flags:{...m.defaultConfig.flags,escalation:true}}` as the second argument of `m.escalate(...)` in `node -e 'import("./src/router.ts").then(m=>...)'`; it gives `{"action":"escalate","tier":"sonnet",...}`.

## Gotchas
No CLI exposes this, so there is no user-facing entry point to drive yet.
