#!/usr/bin/env bash
# Read-only: is this checkout worth driving?
set -euo pipefail
cd "$(dirname "$0")/../../../.."

need() { command -v "$1" >/dev/null 2>&1 || { echo "doctor FAIL: missing $1"; exit 1; }; }
need node
need jq

node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 18)) {
  console.error("doctor FAIL: Node >=22.18 required, got " + process.versions.node);
  process.exit(1);
}
'

if [ ! -d node_modules ]; then
  echo "doctor FAIL: node_modules missing; run npm install"
  exit 1
fi

# Default flags: a Haiku-sized item floors at Sonnet. That is the ready signal.
out=$(echo '{"readinessScore":9,"filesTouched":1,"changedLines":12}' | env -u MODEL_ROUTER_FLAGS -u MODEL_ROUTER_OFF -u CONFIGCAT_SDK_KEY node src/cli.ts)
action=$(jq -r .action <<<"$out")
tier=$(jq -r .tier <<<"$out")
if [ "$action" != run ] || [ "$tier" != sonnet ]; then
  echo "doctor FAIL: expected run/sonnet with default flags, got $action/$tier"
  echo "$out"
  exit 1
fi
echo "doctor OK: node $(node -v), default flags floor Haiku-sized work at sonnet"
