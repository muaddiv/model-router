---
name: verify-model-router
description: Drive and prove the model-router (TypeScript library + `src/cli.ts` CLI that picks a Claude tier, haiku/sonnet/opus, for a work item). Use after changing src/router.ts or src/cli.ts, or to prove a routing, escalation or cost behavior end to end.
---

# Verify model-router

Surface: a CLI (`node src/cli.ts <file|stdin>`) over the pure library in `src/router.ts` (`route`, `escalate`, `estimateCostUsd`). No server, no ports, no data dir, so instances cannot collide.

## Launch

```bash
npm install          # once; Node >=22.18 (or >=23.6) runs .ts directly without a flag, no build step
```

Ready means `node src/cli.ts` prints JSON for a sample item (see Doctor). Nothing to tear down.

## Doctor

Read-only. Passes when it prints `"action": "run"` with `"tier": "haiku"`:

```bash
echo '{"readinessScore":9,"filesTouched":1,"changedLines":12}' | node src/cli.ts
```

If it fails: check `node -v` (needs >=22.18) and that `node_modules` exists.

## Drive

Run the whole mapped journey and capture evidence in one go:

```bash
.claude/skills/verify-model-router/scripts/verify.sh [evidence-dir]
```

It pipes real work-item JSON through the real CLI (the user path), runs `escalate`/`estimateCostUsd` through `node -e` importing `src/router.ts` (the library has no CLI for these), asserts each expected value, and exits non-zero on the first mismatch. Per-feature recipes and expected values are in `features/`; read `features/README.md` first.

## Evidence

Default location: `.verify-evidence/<UTC timestamp>/` (gitignored). Each case writes `<name>.in.json` (the input) and `<name>.out.json` (the real output), plus `summary.txt` listing pass/fail per case. Proof standards:
- Drive through `src/cli.ts` for routing, never by calling internals from a test.
- Capture the input and the resulting decision, not only a pass flag.
- Escalation and cost have no CLI, so the `node -e` call is the real surface; record its printed JSON.
- This tool has no side effects (no files, network or git), so there are none to check.

## Cleanup

Nothing to stop. Never delete `.verify-evidence/`; it is the proof. Remove only scratch files you created outside it.

## Helpers

`scripts/verify.sh [evidence-dir]` as shown above. Executable, requires `jq` and `node`.
