#!/usr/bin/env bash
# Drives the real CLI and library; asserts expected values; writes evidence. Exits non-zero on mismatch.
set -euo pipefail
cd "$(dirname "$0")/../../../.."
OUT="${1:-.verify-evidence/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"; : > "$OUT/summary.txt"
fail=0

# cli <name> <input-json> <jq-expression-that-must-print-true>
cli() {
  printf '%s' "$2" > "$OUT/$1.in.json"
  node src/cli.ts "$OUT/$1.in.json" > "$OUT/$1.out.json"
  if [ "$(jq -r "$3" "$OUT/$1.out.json")" = true ]; then echo "PASS $1" >> "$OUT/summary.txt"
  else echo "FAIL $1: $3" >> "$OUT/summary.txt"; fail=1; fi
}
# reject <name> <input-text> : the CLI must exit 2 with a one-line "error:" and no stack trace
reject() {
  printf '%s' "$2" > "$OUT/$1.in.json"
  set +e; node src/cli.ts "$OUT/$1.in.json" > "$OUT/$1.out.json" 2> "$OUT/$1.err.txt"; code=$?; set -e
  if [ "$code" = 2 ] && grep -q '^error: ' "$OUT/$1.err.txt" && ! grep -q ' at ' "$OUT/$1.err.txt"; then echo "PASS $1" >> "$OUT/summary.txt"
  else echo "FAIL $1: exit $code" >> "$OUT/summary.txt"; fail=1; fi
}
# lib <name> <js-expression-using-m> <jq-expression>
lib() {
  printf '%s' "$2" > "$OUT/$1.in.json"
  node -e "import('./src/router.ts').then(m=>console.log(JSON.stringify($2)))" > "$OUT/$1.out.json"
  if [ "$(jq -r "$3" "$OUT/$1.out.json")" = true ]; then echo "PASS $1" >> "$OUT/summary.txt"
  else echo "FAIL $1: $3" >> "$OUT/summary.txt"; fail=1; fi
}

# Flags decide which gates are live; start from a known state whatever the caller's environment holds.
unset CONFIGCAT_SDK_KEY MODEL_ROUTER_FLAGS MODEL_ROUTER_OFF
MODEL_ROUTER_FLAGS=askHuman,planFirst cli gate-blocked '{"readinessScore":9,"filesTouched":1,"changedLines":5,"blocked":true}' '.action=="ask-human"'
MODEL_ROUTER_FLAGS=askHuman,planFirst cli gate-low     '{"readinessScore":4,"filesTouched":1,"changedLines":5}' '.action=="ask-human"'
MODEL_ROUTER_FLAGS=askHuman,planFirst cli gate-thin    '{"readinessScore":6,"filesTouched":1,"changedLines":5}' '.action=="plan-first" and .plannerTier=="sonnet"'
MODEL_ROUTER_FLAGS=askHuman cli flag-ask-only '{"readinessScore":6,"filesTouched":1,"changedLines":5}' '.action=="run" and .tier=="sonnet"'
cli flags-off-low     '{"readinessScore":3,"filesTouched":1,"changedLines":5}' '.action=="run" and .tier=="sonnet" and (.reason|test("askHuman flag off"))'
cli flags-off-blocked '{"readinessScore":9,"filesTouched":1,"changedLines":5,"blocked":true}' '.action=="run" and .tier=="sonnet" and (.reason|test("askHuman flag off"))'
cli haiku-off     '{"readinessScore":9,"filesTouched":1,"changedLines":12}' '.tier=="sonnet" and (.reason|test("haikuRouting flag off"))'
MODEL_ROUTER_FLAGS=haikuRouting cli tier-haiku '{"readinessScore":9,"filesTouched":1,"changedLines":12}' '.tier=="haiku"'
cli tier-sonnet   '{"readinessScore":9,"filesTouched":3,"changedLines":40}' '.tier=="sonnet"'
cli tier-opus     '{"readinessScore":9,"filesTouched":6,"changedLines":10}' '.tier=="opus"'
cli tier-schema   '{"readinessScore":9,"filesTouched":1,"changedLines":5,"schemaChange":true}' '.tier=="opus"'
cli tier-bigprompt '{"readinessScore":9,"filesTouched":1,"changedLines":5,"estimatedInputTokens":150000}' '.tier=="sonnet"'
RISK=haikuRouting,riskTierBump,humanPlanApproval
MODEL_ROUTER_FLAGS=$RISK cli risk-auth '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' '.tier=="sonnet" and .requiresHumanPlanApproval==true'
MODEL_ROUTER_FLAGS=$RISK cli risk-none '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/ui/b.ts"]}' '.tier=="haiku" and .requiresHumanPlanApproval==false'
MODEL_ROUTER_FLAGS=haikuRouting cli risk-off '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' '.tier=="haiku" and .requiresHumanPlanApproval==false and (.reason|test("riskTierBump flag off")) and (.reason|test("humanPlanApproval flag off"))'
reject bad-json   'nope'
reject bad-field  '{"readinessScore":9,"filesTouched":"1","changedLines":5}'
reject missing    '{}'
printf '%s' '{"riskPaths":["^infra/"]}' > "$OUT/config.in.json"
printf '%s' '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["infra/main.tf"]}' > "$OUT/config-risk.in.json"
MODEL_ROUTER_FLAGS=$RISK node src/cli.ts "$OUT/config-risk.in.json" --config "$OUT/config.in.json" > "$OUT/config-risk.out.json"
if [ "$(jq -r '.tier=="sonnet" and .requiresHumanPlanApproval==true' "$OUT/config-risk.out.json")" = true ]; then echo "PASS config-risk" >> "$OUT/summary.txt"; else echo "FAIL config-risk" >> "$OUT/summary.txt"; fail=1; fi
ON='{...m.defaultConfig,flags:{...m.defaultConfig.flags,escalation:true}}'
lib escalate-up   "m.escalate({tier:'haiku',sameErrorFailures:2,touchedOutsideAllowedFiles:false,tokensUsed:0,testsPassing:false},$ON)" '.action=="escalate" and .tier=="sonnet"'
lib escalate-stop "m.escalate({tier:'opus',sameErrorFailures:2,touchedOutsideAllowedFiles:false,tokensUsed:0,testsPassing:false},$ON)" '.action=="stop"'
lib escalate-off  "m.escalate({tier:'haiku',sameErrorFailures:2,touchedOutsideAllowedFiles:false,tokensUsed:0,testsPassing:false})" '.action=="continue"'
lib cost-sonnet   '{usd:m.estimateCostUsd("sonnet",80000,8000)}' '(.usd-0.24|fabs)<1e-9'

# score <name> <ticket-json> <jq-expression>
score() {
  printf '%s' "$2" > "$OUT/$1.in.json"
  node src/score.ts "$OUT/$1.in.json" > "$OUT/$1.out.json"
  if [ "$(jq -r "$3" "$OUT/$1.out.json")" = true ]; then echo "PASS $1" >> "$OUT/summary.txt"
  else echo "FAIL $1: $3" >> "$OUT/summary.txt"; fail=1; fi
}
GOOD='{"title":"Rename retry flag","body":"Rename `retryCount` to `maxRetries` in src/http/client.ts.\n\n## Acceptance criteria\n- [ ] config key is maxRetries\n- [ ] old key warns\n\n## Out of scope\nRetry timing.\n\nRun `npm test`."}'
score ready-strong "$GOOD" '.readinessScore==10 and .blocked==false'
score ready-vague  '{"title":"Make it better","body":"The app feels slow"}' '.readinessScore<=3'
score ready-capped "$(jq -c '.body|=sub("## Out of scope\\nRetry timing.";"")' <<<"$GOOD")" '.readinessScore==7'
score ready-tbd    "$(jq -c '.body+="\nName is TBD."' <<<"$GOOD")" '.blocked==true'

# gated <name> <flag> <command...> : with the flag off the command must exit 2 and name the flag
# (the flag-on half is not run for the LLM scorer, it would call a real model)
gated() {
  n=$1; f=$2; shift 2
  set +e; "$@" > "$OUT/$n.out.txt" 2> "$OUT/$n.err.txt"; code=$?; set -e
  if [ "$code" = 2 ] && grep -q "$f" "$OUT/$n.err.txt"; then echo "PASS $n" >> "$OUT/summary.txt"
  else echo "FAIL $n: exit $code" >> "$OUT/summary.txt"; fail=1; fi
}
gated llm-scoring-flag llmScoring node src/score.ts --llm "$OUT/ready-strong.in.json"
gated eval-replay-flag evalReplay node src/replay.ts
MODEL_ROUTER_FLAGS=evalReplay node src/replay.ts > "$OUT/replay-nocost.txt"
if ! grep -q '^cost ' "$OUT/replay-nocost.txt"; then echo "PASS cost-flag-off" >> "$OUT/summary.txt"; else echo "FAIL cost-flag-off" >> "$OUT/summary.txt"; fail=1; fi
MODEL_ROUTER_FLAGS=evalReplay,costEstimate node src/replay.ts > "$OUT/replay-cost.txt"
if grep -q '^cost ' "$OUT/replay-cost.txt"; then echo "PASS cost-flag-on" >> "$OUT/summary.txt"; else echo "FAIL cost-flag-on" >> "$OUT/summary.txt"; fail=1; fi

# Kill switches: the GitHub script exits 0 and does nothing when githubIntake is off (event file is never read)
set +e; MODEL_ROUTER_OFF=githubIntake node src/intake-github.ts /no/such/event.json > "$OUT/kill-intake.out.txt" 2> "$OUT/kill-intake.err.txt"; code=$?; set -e
if [ "$code" = 0 ] && grep -q 'githubIntake feature flag is off' "$OUT/kill-intake.out.txt"; then echo "PASS kill-intake" >> "$OUT/summary.txt"; else echo "FAIL kill-intake: exit $code" >> "$OUT/summary.txt"; fail=1; fi
set +e; MODEL_ROUTER_FLAGS=llmScoring MODEL_ROUTER_OFF=groqBackend MODEL_ROUTER_LLM=groq node src/score.ts --llm "$OUT/ready-strong.in.json" > "$OUT/kill-groq.out.txt" 2> "$OUT/kill-groq.err.txt"; code=$?; set -e
if [ "$code" = 2 ] && grep -q 'groq backend is switched off' "$OUT/kill-groq.err.txt"; then echo "PASS kill-groq" >> "$OUT/summary.txt"; else echo "FAIL kill-groq: exit $code" >> "$OUT/summary.txt"; fail=1; fi

cat "$OUT/summary.txt"; echo "evidence: $OUT"
exit $fail
