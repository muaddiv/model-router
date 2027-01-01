---
name: verify-routing-formal
description: Exhaustively check model-router routing promises on the real `route`, `decide`, `parseConfig`, and GitHub intake config lookup. Use after changing `src/router.ts`, `src/intake.ts`, `src/intake-github.ts`, `src/validate.ts`, or `src/flags.ts`, or when a judged Opus cutoff, default-flag guarantee, or judge fallback may have moved.
---

# Verify routing formally

This skill checks routing promises on the real TypeScript, not on `docs/routing.tla`. The TLA+ file is a hand-written design sketch. Nothing in that model imports `src/`. Behavioral CLI drives stay in `.claude/skills/verify-model-router/SKILL.md`.

A pass covers the bound below. It does not prove the judge against a real model, and it does not prove `.github/workflows/route-issue.yml` on GitHub.

## When a change touches this check

Rerun after any edit to:

- `src/router.ts`: `opusSignals`, `SIZE_RULES`, `JUDGED_RULES`, `GATES`, `gate`, `adjust`, `route`
- `src/intake.ts`: `decide`, `keywordIntake`
- `src/validate.ts`: `parseConfig` (`judgeOpusFiles`, `judgeOpusLines`)
- `src/flags.ts`: `DEFAULT_FLAGS`
- `src/intake-github.ts`: `takeConfigFlag`, `loadConfig`
- `src/judge.ts`: `judgeTicket` (undefined on failure is what `decide` treats as fallback)

If those files changed after the sync commit, treat the check as stale until you rerun it and confirm it still describes the code.

## Run

```bash
npm install
npm run verify:routing
```

Node 22.18 or later. No extra verifier binary. The script is `.claude/skills/verify-routing-formal/check.ts`. Runtime is about 80 seconds on this repo.

A pass prints one `PASS` line per property, then `PASS <n> checks in <ms>ms`. A fail prints `FAIL`, the property name, and a counterexample whose fields are `WorkItem`, `Judgment`, `Flags`, `Config`, or intake stdout.

## Properties, tools, and why

Each property is a claim about `route()` or `decide()` output. Exhaustive enumeration of the real functions beats TLC here because the decision is a pure function of a small input, plus one sequential fallback in `decide`. TLA+ stays unused for these proofs. If you still run TLC on `docs/routing.tla`, read the result with the pstack `/statechart` skill.

1. `judged-opus-gate`. A judged `run` is on `opus` exactly when at least three of six signals agree: `needsPlan`, effort `l` or `xl`, `filesTouched >= judgeOpusFiles`, `changedLines >= judgeOpusLines`, three gaps, and (with `judgeFields` full) a type other than `bug`. `riskTierBump` cannot send that item to Opus. Harm: a small judged ticket burns the Opus budget, or a large one stays on Sonnet. Tool: enumerate `route()`. Code: `opusSignals` and `adjust` in `src/router.ts`.
2. `low-confidence-never-opus`. `confidence: "low"` never yields Opus unless three signals already agree, including when `riskTierBump` is on. Harm: uncertainty alone picks the expensive tier. Tool: enumerate `route()`. Code: `JUDGED_RULES` and `adjust` in `src/router.ts`. Confidence may lift Haiku to Sonnet. It cannot reach Opus.
3. `default-flags-never-stop`. With `askHuman` and `planFirst` off, the action is `run`. Harm: default intake blocks tickets the flags were meant to let through. Tool: enumerate `route()` and call `decide()`. Code: `GATES` and `gate` in `src/router.ts`.
4. `judge-failure-falls-back`. With `llmScoring` on, missing judge deps or a failed `judgeTicket` uses the keyword scorer, leaves `workItem.judgment` unset, and writes `Judge unavailable, used the keyword scorer.` Harm: a bad model reply invents a tier. Tool: call real `decide()` with stub `complete` functions. Code: `decide` in `src/intake.ts`. This is sequential control flow, so the real function is the check.
5. `llm-scoring-off-uses-keyword`. With `llmScoring` off, `decide` never calls the judge and never attaches a judgment. Harm: switching the judge off does not stop ticket text going to a model. Tool: call real `decide()`. Code: the `llmScoring` guard in `decide`.
6. `default-never-haiku`. With `haikuRouting` off, a `run` tier is never `haiku`. Harm: default routing spends Haiku on work the flag was meant to keep on Sonnet. Tool: enumerate `route()` and call `decide()`. Code: `adjust` in `src/router.ts`.
7. `keyword-opus-gate`. A keyword `run` on `opus` requires `filesTouched > 5`, `newModule`, `crossCutting`, or `schemaChange`. `riskTierBump` cannot send that item to Opus. Harm: a Sonnet-sized risk path burns the Opus budget. Tool: enumerate `route()`. Code: `SIZE_RULES` and `adjust` in `src/router.ts`.
8. `intake-config-opus-cutoff`. GitHub intake loads `judgeOpusFiles` through `parseConfig`. Lookup order is `--config`, else `MODEL_ROUTER_CONFIG`, else `./model-router.config.json`, else defaults. Harm: a repo cutoff never reaches judged Opus. Tool: spawn `src/intake-github.ts --dry-run` against a stub OpenAI-compatible server. Code: `loadConfig` in `src/intake-github.ts` and `parseConfig` in `src/validate.ts`. The stub is not a real model.

## Bounds

Judged `route()` inputs:

- `type`: bug, feature, refactor, chore, spike
- `effort`: xs, s, m, l, xl
- `risk`: low, elevated, high
- `confidence`: high, medium, low
- `gaps`: none, two (one needs_decision), three discoverable
- `needsPlan`: missing, false, true
- `filesTouched` and `changedLines`: missing, 0, cutoff-1, cutoff, cutoff+1
- cutoffs from `parseConfig`: (4, 150), (3, 50), (20, 2000)
- `judgeFields`: effort, effort+risk, full
- flags: every combination of `askHuman`, `planFirst`, `haikuRouting`, `riskTierBump`. Other opt-in flags stay at `DEFAULT_FLAGS`. Kill switches stay on.
- `paths`: omitted, `src/ui/button.ts`, `src/auth/login.ts`

Keyword `route()` inputs: readiness 0, 4, 5, 7, 8, 10. filesTouched 1, 2, 5, 6. changedLines 0, 29, 30. blocked, hasPlan, newModule, schemaChange each true or false. estimatedInputTokens 0, 100000, 100001. paths omitted or the auth path. Same 16 flag combinations.

`decide()` uses three issues: a rename, a vague title, and an auth path. Judge failures: missing deps, invalid JSON, invalid effort, thrown 429. One valid stub reply checks the judged path still runs.

Intake config uses one stub judgment: effort `l`, 4 files, 40 lines, `needsPlan` true. The default cutoff 4 and cutoff 3 route Opus. Cutoff 10 keeps Sonnet.

Assumptions: `route` and `decide` stay pure aside from the injected `complete` stub. Regex risk paths match `src/auth/login.ts`. Config numbers are the ones `parseConfig` accepts.

## Not covered

- Real LLM replies, quote checks, or `eval/calibrate.ts`
- A real GitHub Actions run or `gh` comment upsert
- `escalate`, `estimateCostUsd`, ConfigCat, and kill-switch fallback inside `loadFlags`
- Keyword size integers outside the listed set
- `judgeOpusFiles` or `judgeOpusLines` other than the three pairs
- One gap alone, or gap text other than the two fixtures
- `humanPlanApproval`, which does not change the tier
- Token budgets and `riskPaths` beyond the built-in auth regex

## Risk bump and Opus

`adjust` lifts Haiku to Sonnet when `riskTierBump` is on and a path matches. It does not raise Sonnet to Opus. A judged item reaches Opus only through `opusSignals`. A keyword item reaches Opus only through the size rules. `docs/routing.tla` models that cap with `BumpRisk`.

## If the check fails

Replay the printed input through `route()` or `decide()`. If the real output matches the counterexample, the code broke the property. Report that. Do not edit the property to make the run pass. If the real output does not match, the checker drifted from the code. Update `.claude/skills/verify-routing-formal/check.ts` from the current functions, then rerun.

To confirm the check can still fail, change `OPUS_SIGNALS_NEEDED` to 2, rerun, then revert. The judged-opus-gate property must go red.

## Coverage record

Sync commit: `aafa1b645d6f1970870bbe82e6d1cd8fb36a273a` (`docs(readme): limit the README to core model routing (#25)`).

The checker landed in `67495f39d9c01788e1ef33700a01a679fe90c059` (`feat(verify): check routing promises on the real router (#22)`). `6bfb54e92985eb654f2c563b30ffc45856afc466` (`fix(router): cap riskTierBump at Sonnet (#23)`) then capped `adjust` and dropped the risk-bump carve-out from the checker. `#25` changed only `README.md`.

At `aafa1b6` the checker described `isBig`, `SIZE_RULES`, `JUDGED_RULES`, `GATES`, `gate`, `adjust`, `route`, `decide`, `keywordIntake`, `parseConfig`, `DEFAULT_FLAGS`, `takeConfigFlag`, and `loadConfig`. `adjust` lifts Haiku to Sonnet on a risk path and never raises a tier to Opus.

Move this sync commit forward only after you rerun `npm run verify:routing` on the new code and confirm every property still names those functions.
