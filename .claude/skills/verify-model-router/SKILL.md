---
name: verify-model-router
description: Drive and prove model-router routing. Surfaces are the CLI (`src/cli.ts`), keyword scorer (`src/score.ts`), GitHub intake dry-run (`src/intake-github.ts --dry-run`), the LLM judge behind `llmScoring`, eval replay, and the Carbon dataset/calibrate tools. Use after changing routing, intake, the judge, flags, or those eval tools.
---

# Verify model-router

This skill is for the next agent. Drive the real CLIs. Capture input and output. Do not claim a real-model run unless `claude`, `CLAUDE_BIN`, a real `LLM_API_KEY` provider, or `ANTHROPIC_API_KEY` actually answered.

Surface: short-lived Node CLIs. No server, no ports in the product, no shared data dir. Two drives can run side by side if each uses its own evidence dir, stub port, and temp `gh` shim.

Node does **not** load `.env`. Flags come from `MODEL_ROUTER_FLAGS`, `MODEL_ROUTER_OFF`, and `CONFIGCAT_SDK_KEY`. To load a file: `node --env-file=.env ...`.

Optional flags default **off**: `askHuman`, `planFirst`, `haikuRouting`, `riskTierBump`, `humanPlanApproval`, `escalation`, `llmScoring`, `evalReplay`, `costEstimate`. Kill switches default **on**: `githubIntake`, `llmBackend`, `claudeCliBackend`, `anthropicApiBackend`.

The CLI rejects a `judgment` field. Judged tiers are reached through intake (`llmScoring` on) or `route()` with a judgment attached (replay/eval). Keyword size rules are the CLI path.

## Launch

```bash
npm install          # once; Node >=22.18 runs .ts directly; no build step
```

Ready signal: Doctor prints `doctor OK`. Each drive is a new process. Nothing stays up except a stub LLM you started.

Teardown: kill only the stub PID you started. Never delete `.verify-evidence/`.

## Doctor

One read-only check:

```bash
.claude/skills/verify-model-router/scripts/doctor.sh
```

Passes when Node is >=22.18, `jq` and `node_modules` exist, and a Haiku-sized work item with default flags prints `"action": "run"` and `"tier": "sonnet"` (Haiku is behind `haikuRouting`, which is off).

## Drive

Read `features/README.md`, then the feature file. Full mapped run:

```bash
.claude/skills/verify-model-router/scripts/verify.sh [evidence-dir]
```

Put `MODEL_ROUTER_FLAGS` on the `node` process, not on `echo`. `MODEL_ROUTER_FLAGS=haikuRouting echo '...' | node src/cli.ts` leaves the flag unset for Node.

GitHub intake: always `--dry-run` with an event file. Never post to GitHub. Observe skip: put a failing `gh` first on `PATH` and confirm it is not called and the comment still prints.

Judge: this VM usually has no model backend. Drive the judge with the skill's stub at the production OpenAI-compatible boundary (`LLM_BASE_URL`). That is not a real-model run. Owner-run real judge: `CLAUDE_BIN=... MODEL_ROUTER_FLAGS=llmScoring node --env-file=.env src/intake-github.ts --dry-run event.json`.

Carbon: `eval/build-dataset.ts` needs GitHub GraphQL (`GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`). `eval/calibrate.ts` needs `llmScoring` and a judge backend. A stub can prove the harness. A 150-issue real Claude calibration is owner-run.

## Evidence

Default: `.verify-evidence/<UTC timestamp>/` (gitignored). Capture:

- `<case>.in.json` / event fixtures and `<case>.out.json` or `.out.txt` (the real CLI output)
- `summary.txt` with `PASS`, `FAIL`, or `UNREACHABLE` per case
- dry-run: comment text plus empty `gh` call log
- judge stub: comment showing `Judged by a model` or the fallback line
- replay: the printed report
- calibrate stub: markdown plus `*.calibration.json`

Proof standards:

- Drive `src/cli.ts`, `src/score.ts`, `src/intake-github.ts --dry-run`, `src/replay.ts`, `eval/build-dataset.ts`, `eval/calibrate.ts`. Do not treat unit tests as the user path.
- Capture the action and the resulting decision, not only a pass flag.
- Dry-run: verify by observation that `gh` is not invoked.
- Mocks only at the LLM HTTP boundary the product already isolates (`LLM_BASE_URL`).
- `UNREACHABLE` needs the prerequisite and the route attempted. It is not a silent skip.

## Cleanup

Stop only the stub (and temp dirs) this run started. Leave `.verify-evidence/` in place. Confirm `summary.txt` still exists after cleanup.

## Helpers

All executable. Invoke from the repo root.

```bash
.claude/skills/verify-model-router/scripts/doctor.sh
.claude/skills/verify-model-router/scripts/verify.sh
.claude/skills/verify-model-router/scripts/stub-llm.mjs   # started by verify.sh; STUB_LLM_PORT_FILE records the port
```

`verify.sh` needs `jq` and Node. It starts and stops the stub itself.
