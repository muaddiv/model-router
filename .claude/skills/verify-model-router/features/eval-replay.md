# Eval replay

## Sub-features

- `node src/replay.ts [cases.json]` (default `eval/cases.synthetic.json`) needs `evalReplay`.
- Prints exact / under-routed / over-routed. `costEstimate` adds dollar lines.
- Bundled cases are **synthetic**. They exercise the harness, not router quality.
- A work item may carry `judgment`. CLI still cannot.

## How to get to it (user POV)

```bash
MODEL_ROUTER_FLAGS=evalReplay node src/replay.ts
MODEL_ROUTER_FLAGS=evalReplay,costEstimate node src/replay.ts
```

## Driving it with the CLI

`verify.sh`: `replay-flag-off`, `replay-on`, `replay-cost`. Capture the printed report.

## Gotchas

- Synthetic `minTier` labels are invented.
- There is no real `minTier` set from replaying tickets on Haiku/Sonnet/Opus.
- Replay uses default flags from `loadFlags()`, so optional gates stay off unless env/ConfigCat turns them on.
