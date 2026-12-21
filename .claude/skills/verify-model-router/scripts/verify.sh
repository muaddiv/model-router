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
# lib <name> <js-expression-using-m> <jq-expression>
lib() {
  printf '%s' "$2" > "$OUT/$1.in.json"
  node -e "import('./src/router.ts').then(m=>console.log(JSON.stringify($2)))" > "$OUT/$1.out.json"
  if [ "$(jq -r "$3" "$OUT/$1.out.json")" = true ]; then echo "PASS $1" >> "$OUT/summary.txt"
  else echo "FAIL $1: $3" >> "$OUT/summary.txt"; fail=1; fi
}

cli gate-blocked  '{"readinessScore":9,"filesTouched":1,"changedLines":5,"blocked":true}' '.action=="ask-human"'
cli gate-low      '{"readinessScore":4,"filesTouched":1,"changedLines":5}' '.action=="ask-human"'
cli gate-thin     '{"readinessScore":6,"filesTouched":1,"changedLines":5}' '.action=="plan-first" and .plannerTier=="sonnet"'
cli tier-haiku    '{"readinessScore":9,"filesTouched":1,"changedLines":12}' '.tier=="haiku"'
cli tier-sonnet   '{"readinessScore":9,"filesTouched":3,"changedLines":40}' '.tier=="sonnet"'
cli tier-opus     '{"readinessScore":9,"filesTouched":6,"changedLines":10}' '.tier=="opus"'
cli tier-schema   '{"readinessScore":9,"filesTouched":1,"changedLines":5,"schemaChange":true}' '.tier=="opus"'
cli tier-bigprompt '{"readinessScore":9,"filesTouched":1,"changedLines":5,"estimatedInputTokens":150000}' '.tier=="sonnet"'
cli risk-auth     '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' '.tier=="sonnet" and .requiresHumanPlanApproval==true'
cli risk-none     '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/ui/b.ts"]}' '.tier=="haiku" and .requiresHumanPlanApproval==false'
lib escalate-up   'm.escalate({tier:"haiku",sameErrorFailures:2,touchedOutsideAllowedFiles:false,tokensUsed:0,testsPassing:false})' '.action=="escalate" and .tier=="sonnet"'
lib escalate-stop 'm.escalate({tier:"opus",sameErrorFailures:2,touchedOutsideAllowedFiles:false,tokensUsed:0,testsPassing:false})' '.action=="stop"'
lib cost-sonnet   '{usd:m.estimateCostUsd("sonnet",80000,8000)}' '(.usd-0.24|fabs)<1e-9'

cat "$OUT/summary.txt"; echo "evidence: $OUT"
exit $fail
