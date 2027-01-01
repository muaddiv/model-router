#!/usr/bin/env bash
# Drive model-router routing surfaces and write evidence. Exit non-zero on mismatch.
# UNREACHABLE is recorded, not treated as a pass of the missing prerequisite.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"
SKILL="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
OUT="${1:-.verify-evidence/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"
: > "$OUT/summary.txt"
fail=0
STUB_PID=""
WORKDIR=""

cleanup_started() {
  if [ -n "${STUB_PID}" ] && kill -0 "$STUB_PID" 2>/dev/null; then
    kill "$STUB_PID" 2>/dev/null || true
    wait "$STUB_PID" 2>/dev/null || true
  fi
  STUB_PID=""
  if [ -n "${WORKDIR}" ] && [ -d "$WORKDIR" ]; then
    rm -rf "$WORKDIR"
  fi
  WORKDIR=""
}
trap cleanup_started EXIT

pass() { echo "PASS $1" >> "$OUT/summary.txt"; }
failc() { echo "FAIL $1: $2" >> "$OUT/summary.txt"; fail=1; }
unreach() { echo "UNREACHABLE $1: $2" >> "$OUT/summary.txt"; }

# Isolate flag env so a caller's shell cannot change the default-flag cases.
base_env() {
  unset CONFIGCAT_SDK_KEY MODEL_ROUTER_FLAGS MODEL_ROUTER_OFF MODEL_ROUTER_LLM MODEL_ROUTER_CONFIG
  unset LLM_API_KEY LLM_BASE_URL LLM_MODEL ANTHROPIC_API_KEY CLAUDE_BIN
  # The judge is on by default. Off here so no keyword case calls a real model.
  export MODEL_ROUTER_OFF=llmScoring
}

cli() {
  local name=$1 input=$2 expr=$3
  printf '%s' "$input" > "$OUT/$name.in.json"
  if node src/cli.ts "$OUT/$name.in.json" > "$OUT/$name.out.json" 2> "$OUT/$name.err.txt"; then
    if [ "$(jq -r "$expr" "$OUT/$name.out.json")" = true ]; then pass "$name"
    else failc "$name" "$expr"; fi
  else
    failc "$name" "cli exit $?"
  fi
}

reject() {
  local name=$1 input=$2
  printf '%s' "$input" > "$OUT/$name.in.json"
  set +e
  node src/cli.ts "$OUT/$name.in.json" > "$OUT/$name.out.json" 2> "$OUT/$name.err.txt"
  local code=$?
  set -e
  if [ "$code" = 2 ] && grep -q '^error: ' "$OUT/$name.err.txt" && ! grep -q ' at ' "$OUT/$name.err.txt"; then pass "$name"
  else failc "$name" "exit $code"; fi
}

echo "== doctor ==" | tee "$OUT/doctor.txt"
if "$SKILL/scripts/doctor.sh" >> "$OUT/doctor.txt" 2>&1; then pass doctor
else failc doctor "see doctor.txt"; cat "$OUT/summary.txt"; exit 1; fi

base_env

# --- CLI routing (keyword size rules) ---
cli flags-off-haiku-sized '{"readinessScore":9,"filesTouched":1,"changedLines":12}' '.action=="run" and .tier=="sonnet" and (.reason|test("haikuRouting flag off"))'
MODEL_ROUTER_FLAGS=haikuRouting cli haiku-on '{"readinessScore":9,"filesTouched":1,"changedLines":12}' '.action=="run" and .tier=="haiku"'
base_env
cli sonnet-size '{"readinessScore":9,"filesTouched":3,"changedLines":40}' '.action=="run" and .tier=="sonnet"'
cli opus-files '{"readinessScore":9,"filesTouched":6,"changedLines":10}' '.action=="run" and .tier=="opus"'
cli opus-schema '{"readinessScore":9,"filesTouched":1,"changedLines":5,"schemaChange":true}' '.action=="run" and .tier=="opus"'
cli flags-off-low '{"readinessScore":3,"filesTouched":1,"changedLines":5}' '.action=="run" and .tier=="sonnet" and (.reason|test("askHuman flag off"))'
MODEL_ROUTER_FLAGS=askHuman,planFirst cli gate-low '{"readinessScore":4,"filesTouched":1,"changedLines":5}' '.action=="ask-human"'
MODEL_ROUTER_FLAGS=askHuman,planFirst cli gate-thin '{"readinessScore":6,"filesTouched":1,"changedLines":5}' '.action=="plan-first" and .plannerTier=="sonnet"'
base_env
cli risk-off '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' '.tier=="sonnet" and .requiresHumanPlanApproval==false and (.reason|test("riskTierBump flag off"))'
MODEL_ROUTER_FLAGS=haikuRouting,riskTierBump,humanPlanApproval cli risk-on '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["src/auth/x.ts"]}' '.tier=="sonnet" and .requiresHumanPlanApproval==true'
base_env
reject bad-json 'nope'
reject judgment-rejected '{"readinessScore":9,"filesTouched":1,"changedLines":5,"judgment":{"type":"bug"}}'

printf '%s' '{"riskPaths":["^infra/"],"judgeOpusFiles":4,"judgeOpusLines":150}' > "$OUT/config.in.json"
printf '%s' '{"readinessScore":9,"filesTouched":1,"changedLines":5,"paths":["infra/main.tf"]}' > "$OUT/config-risk.in.json"
MODEL_ROUTER_FLAGS=haikuRouting,riskTierBump,humanPlanApproval node src/cli.ts "$OUT/config-risk.in.json" --config "$OUT/config.in.json" > "$OUT/config-risk.out.json"
if [ "$(jq -r '.tier=="sonnet" and .requiresHumanPlanApproval==true' "$OUT/config-risk.out.json")" = true ]; then pass config-risk
else failc config-risk "config file risk path"; fi
base_env

# CLI does not load judgment, so judged Opus is proven through route() with a judgment attached.
# That is the library surface replay and intake use; the CLI rejects the field.
node --input-type=module -e '
import { defaultConfig, route } from "./src/router.ts";
const j = (o) => ({ readinessScore: 9, filesTouched: 1, changedLines: 12, judgment: { type: "bug", effort: "m", risk: "low", confidence: "high", gaps: [], ...o } });
const tier = (item, cfg = defaultConfig) => { const d = route(item, cfg); return d.action === "run" ? d.tier : d.action; };
const rows = {
  opusFiles: tier(j({ effort: "l", filesTouched: 4, needsPlan: true })),
  opusLines: tier(j({ effort: "l", changedLines: 150, needsPlan: true })),
  twoSignals: tier(j({ filesTouched: 10, changedLines: 700 })),
  lowConf: tier(j({ confidence: "low", effort: "m" })),
  highRiskHaiku: tier(j({ effort: "xs", risk: "high" })),
  featureFloor: tier(j({ type: "feature", effort: "xs" })),
};
console.log(JSON.stringify(rows));
' > "$OUT/judged-route.out.json"
if [ "$(jq -r '.opusFiles=="opus" and .opusLines=="opus" and .twoSignals=="sonnet" and .lowConf=="sonnet" and .highRiskHaiku=="sonnet" and .featureFloor=="sonnet"' "$OUT/judged-route.out.json")" = true ]; then pass judged-route
else failc judged-route "see judged-route.out.json"; fi

# --- keyword score ---
node src/score.ts "$SKILL/fixtures/ticket-strong.json" > "$OUT/score-strong.out.json"
if [ "$(jq -r '.readinessScore==10 and .blocked==false' "$OUT/score-strong.out.json")" = true ]; then pass score-strong
else failc score-strong "expected 10"; fi
echo '{"title":"Make it better","body":"The app feels slow"}' | node src/score.ts > "$OUT/score-vague.out.json"
if [ "$(jq -r '.readinessScore<=3' "$OUT/score-vague.out.json")" = true ]; then pass score-vague
else failc score-vague "expected low score"; fi
set +e
node src/score.ts --llm "$SKILL/fixtures/ticket-strong.json" > "$OUT/score-llm-off.out.txt" 2> "$OUT/score-llm-off.err.txt"
code=$?
set -e
if [ "$code" = 2 ] && grep -q llmScoring "$OUT/score-llm-off.err.txt"; then pass score-llm-flag-off
else failc score-llm-flag-off "exit $code"; fi

# --- GitHub intake dry-run: observe that gh is never called ---
WORKDIR=$(mktemp -d)
mkdir -p "$WORKDIR/bin"
GH_LOG="$WORKDIR/gh.log"
: > "$GH_LOG"
cat > "$WORKDIR/bin/gh" <<EOF
#!/bin/sh
echo "\$@" >> "$GH_LOG"
echo "fake gh should not run during --dry-run" >&2
exit 1
EOF
chmod +x "$WORKDIR/bin/gh"
cp "$SKILL/fixtures/event.json" "$OUT/intake-event.json"
set +e
PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run "$OUT/intake-event.json" > "$OUT/intake-dry.out.txt" 2> "$OUT/intake-dry.err.txt"
code=$?
set -e
cp "$GH_LOG" "$OUT/intake-dry.gh.log"
if [ "$code" = 0 ] && grep -q 'Route to `sonnet`' "$OUT/intake-dry.out.txt" && grep -q 'Readiness' "$OUT/intake-dry.out.txt" && [ ! -s "$GH_LOG" ]; then pass intake-dry-run
else failc intake-dry-run "exit $code gh_log=$(wc -c < "$GH_LOG")"; fi

set +e
MODEL_ROUTER_OFF=githubIntake PATH="$WORKDIR/bin:$PATH" node src/intake-github.ts /no/such/event.json > "$OUT/kill-intake.out.txt" 2> "$OUT/kill-intake.err.txt"
code=$?
set -e
if [ "$code" = 0 ] && grep -q 'githubIntake feature flag is off' "$OUT/kill-intake.out.txt" && [ ! -s "$GH_LOG" ]; then pass kill-intake
else failc kill-intake "exit $code"; fi

# --- LLM judge via stub at the OpenAI-compatible boundary ---
start_stub() {
  local extra=${1:-}
  local mode=${2:-ok}
  local portfile="$WORKDIR/stub.port"
  rm -f "$portfile"
  STUB_LLM_PORT=0 STUB_LLM_PORT_FILE="$portfile" STUB_LLM_MODE="$mode" STUB_JUDGE_EXTRA="$extra" \
    node "$SKILL/scripts/stub-llm.mjs" > "$OUT/stub-llm.log" 2>&1 &
  STUB_PID=$!
  for _ in $(seq 1 50); do
    [ -s "$portfile" ] && break
    sleep 0.05
  done
  if [ ! -s "$portfile" ]; then
    failc stub-llm "did not start"
    return 1
  fi
  STUB_PORT=$(cat "$portfile")
}

stop_stub() {
  if [ -n "${STUB_PID}" ] && kill -0 "$STUB_PID" 2>/dev/null; then
    kill "$STUB_PID" 2>/dev/null || true
    wait "$STUB_PID" 2>/dev/null || true
  fi
  STUB_PID=""
}

# Sets no flags: these cases also prove the judge is on by default.
judge_env() {
  unset MODEL_ROUTER_OFF
  export MODEL_ROUTER_LLM=llm
  export LLM_API_KEY=stub
  export LLM_BASE_URL="http://127.0.0.1:${STUB_PORT}/v1"
  export LLM_MODEL=stub
}

if start_stub '{"effort":"xs","type":"bug"}'; then
  judge_env
  set +e
  PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run "$OUT/intake-event.json" > "$OUT/judge-ok.out.txt" 2> "$OUT/judge-ok.err.txt"
  code=$?
  set -e
  if [ "$code" = 0 ] && grep -q 'Judged by a model' "$OUT/judge-ok.out.txt" && grep -q 'effort `xs`' "$OUT/judge-ok.out.txt" && [ ! -s "$GH_LOG" ]; then pass judge-stub-ok
  else failc judge-stub-ok "exit $code"; fi

  node src/score.ts --llm "$SKILL/fixtures/ticket-strong.json" > "$OUT/score-llm-stub.out.json" 2> "$OUT/score-llm-stub.err.txt" || true
  if [ "$(jq -r '.readinessScore==10 and .blocked==false' "$OUT/score-llm-stub.out.json" 2>/dev/null)" = true ]; then pass score-llm-stub
  else failc score-llm-stub "stub --llm score"; fi
  stop_stub
  base_env
fi

if start_stub '{"effort":"l","type":"bug","filesTouched":10,"changedLines":40,"needsPlan":true,"risk":"high"}'; then
  judge_env
  PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run "$OUT/intake-event.json" > "$OUT/judge-opus.out.txt"
  if grep -q 'Route to `opus`' "$OUT/judge-opus.out.txt" && grep -q 'needsPlan `true`' "$OUT/judge-opus.out.txt"; then pass judge-stub-opus
  else failc judge-stub-opus "expected opus from needsPlan, effort l and 10 files"; fi
  stop_stub
  base_env
fi

if start_stub '{"effort":"l","type":"bug","filesTouched":4,"changedLines":40,"needsPlan":true}'; then
  judge_env
  CFGDIR="$WORKDIR/intake-cfg"
  NOCFGDIR="$WORKDIR/intake-nocfg"
  mkdir -p "$CFGDIR" "$NOCFGDIR"
  printf '%s' '{"judgeOpusFiles":10}' > "$CFGDIR/model-router.config.json"
  printf '%s' '{"judgeOpusFiles":10}' > "$OUT/intake-config.in.json"
  cp "$OUT/intake-event.json" "$CFGDIR/event.json"
  cp "$OUT/intake-event.json" "$NOCFGDIR/event.json"
  (cd "$CFGDIR" && PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node "$ROOT/src/intake-github.ts" --dry-run event.json) > "$OUT/intake-config-raised.out.txt"
  if grep -q 'Judged by a model' "$OUT/intake-config-raised.out.txt" && grep -q 'Route to `sonnet`' "$OUT/intake-config-raised.out.txt"; then pass intake-config-raised
  else failc intake-config-raised "expected sonnet when judgeOpusFiles=10 and stub estimates 4 files"; fi
  (cd "$NOCFGDIR" && PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node "$ROOT/src/intake-github.ts" --dry-run event.json) > "$OUT/intake-config-default.out.txt"
  if grep -q 'Judged by a model' "$OUT/intake-config-default.out.txt" && grep -q 'Route to `opus`' "$OUT/intake-config-default.out.txt"; then pass intake-config-default
  else failc intake-config-default "expected opus from three signals with no config file"; fi
  printf '{' > "$CFGDIR/model-router.config.json"
  set +e
  (cd "$CFGDIR" && PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node "$ROOT/src/intake-github.ts" --dry-run event.json) > "$OUT/intake-config-bad.out.txt" 2> "$OUT/intake-config-bad.err.txt"
  code=$?
  set -e
  if [ "$code" = 2 ] && grep -q '^error: ' "$OUT/intake-config-bad.err.txt" && [ "$(wc -l < "$OUT/intake-config-bad.err.txt")" -eq 1 ]; then pass intake-config-bad
  else failc intake-config-bad "exit $code"; fi
  stop_stub
  base_env
fi

if start_stub '{"effort":"m","confidence":"low","filesTouched":2,"changedLines":40,"needsPlan":false}'; then
  judge_env
  PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run "$OUT/intake-event.json" > "$OUT/judge-lowconf.out.txt"
  if grep -q 'Route to `sonnet`' "$OUT/judge-lowconf.out.txt" && ! grep -q 'Route to `opus`' "$OUT/judge-lowconf.out.txt"; then pass judge-stub-lowconf
  else failc judge-stub-lowconf "low confidence must not yield opus"; fi
  stop_stub
  base_env
fi

if start_stub '' http500; then
  judge_env
  PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run "$OUT/intake-event.json" > "$OUT/judge-fail.out.txt"
  if grep -q 'Judge unavailable, used the keyword scorer.' "$OUT/judge-fail.out.txt" && grep -q 'Readiness' "$OUT/judge-fail.out.txt"; then pass judge-fallback
  else failc judge-fallback "expected keyword fallback"; fi
  stop_stub
  base_env
fi

# No stub, no real backend: intake falls back; this is not a real-model run.
set +e
MODEL_ROUTER_OFF= CLAUDE_BIN=/usr/bin/false PATH="$WORKDIR/bin:$PATH" GITHUB_REPOSITORY=o/r node src/intake-github.ts --dry-run "$OUT/intake-event.json" > "$OUT/judge-nobackend.out.txt" 2> "$OUT/judge-nobackend.err.txt"
code=$?
set -e
if [ "$code" = 0 ] && grep -q 'Judge unavailable, used the keyword scorer.' "$OUT/judge-nobackend.out.txt"; then pass judge-nobackend-fallback
else failc judge-nobackend-fallback "exit $code"; fi
if command -v claude >/dev/null 2>&1 || [ -n "${CLAUDE_BIN:-}" ] || [ -n "${ANTHROPIC_API_KEY:-}" ]; then
  echo "note: a real backend binary/key is present; this runner still used the stub and did not claim a real-model run" >> "$OUT/summary.txt"
else
  unreach judge-real-model "no claude CLI, CLAUDE_BIN, LLM provider, or ANTHROPIC_API_KEY; owner-run with CLAUDE_BIN"
fi
base_env

# --- eval replay ---
set +e
node src/replay.ts > "$OUT/replay-off.out.txt" 2> "$OUT/replay-off.err.txt"
code=$?
set -e
if [ "$code" = 2 ] && grep -q evalReplay "$OUT/replay-off.err.txt"; then pass replay-flag-off
else failc replay-flag-off "exit $code"; fi
MODEL_ROUTER_FLAGS=evalReplay node src/replay.ts > "$OUT/replay-on.out.txt"
if grep -q '^cases ' "$OUT/replay-on.out.txt" && ! grep -q '^cost ' "$OUT/replay-on.out.txt"; then pass replay-on
else failc replay-on "expected synthetic report without cost lines"; fi
MODEL_ROUTER_FLAGS=evalReplay,costEstimate node src/replay.ts > "$OUT/replay-cost.out.txt"
if grep -q '^cost ' "$OUT/replay-cost.out.txt"; then pass replay-cost
else failc replay-cost "expected cost lines"; fi
base_env

# --- Carbon calibrate / dataset ---
set +e
node eval/calibrate.ts "$SKILL/fixtures/mini.dataset.json" > "$OUT/calibrate-off.out.txt" 2> "$OUT/calibrate-off.err.txt"
code=$?
set -e
if [ "$code" = 2 ] && grep -q llmScoring "$OUT/calibrate-off.err.txt"; then pass calibrate-flag-off
else failc calibrate-flag-off "exit $code"; fi

if start_stub '{"effort":"s","filesTouched":2,"changedLines":40,"needsPlan":false}'; then
  judge_env
  set +e
  node eval/calibrate.ts "$SKILL/fixtures/mini.dataset.json" --concurrency 1 --cache "$OUT/mini.judge-cache.json" --out "$OUT/mini.calibration.json" > "$OUT/calibrate-stub.out.txt" 2> "$OUT/calibrate-stub.err.txt"
  code=$?
  set -e
  if [ "$code" = 0 ] && [ -f "$OUT/mini.calibration.json" ] && grep -q 'What-if' "$OUT/calibrate-stub.out.txt"; then pass calibrate-stub
  else failc calibrate-stub "exit $code"; fi
  stop_stub
  base_env
fi

# Live Carbon fetch: needs a GitHub token (env or gh auth token). Writes only under evidence.
token_ok=0
if [ -n "${GITHUB_TOKEN:-}${GH_TOKEN:-}" ]; then token_ok=1
elif command -v gh >/dev/null 2>&1 && gh auth token >/dev/null 2>&1; then token_ok=1
fi
if [ "$token_ok" = 1 ]; then
  set +e
  node eval/build-dataset.ts --repo carbon-design-system/carbon --limit 1 --out "$OUT/carbon-smoke.dataset.json" > "$OUT/dataset-smoke.out.txt" 2> "$OUT/dataset-smoke.err.txt"
  code=$?
  set -e
  if [ "$code" = 0 ] && [ "$(jq -r '.cases|length' "$OUT/carbon-smoke.dataset.json")" = 1 ]; then pass dataset-smoke
  else failc dataset-smoke "exit $code"; fi
else
  unreach dataset-smoke "no GITHUB_TOKEN/GH_TOKEN and gh auth token failed"
fi

# Full 150-issue real-model calibration is owner-run.
unreach calibrate-real-carbon "needs the 150-issue dataset plus a real judge backend (owner Mac Claude CLI). This runner used a 2-case fixture and the stub."

# Evidence must survive cleanup of processes we started.
cleanup_started
trap - EXIT
if [ -f "$OUT/summary.txt" ] && [ -f "$OUT/intake-dry.out.txt" ]; then pass evidence-survives-cleanup
else failc evidence-survives-cleanup "evidence missing after cleanup"; fi

cat "$OUT/summary.txt"
echo "evidence: $OUT"
exit $fail
