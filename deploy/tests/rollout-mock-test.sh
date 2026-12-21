#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export ROLLOUT_TEST_LOG="$tmp/calls" ROLLOUT_FAIL='' ROLLOUT_ROUTE_FAIL='' ROLLOUT_EDGE_DRIFT=''
docker() {
  printf '%s\n' "$*" >> "$ROLLOUT_TEST_LOG"
  if [[ "$1" == exec && "${3:-}" == touch ]]; then touch "${ROLLOUT_TEST_LOG}.${2}"; fi
  if [[ "$1" == inspect && "$*" == *com.docker.compose.config-hash* ]]; then if [[ -n "$ROLLOUT_EDGE_DRIFT" ]]; then echo stalehash; else echo mockhash; fi; return 0; fi
  if [[ "$1" == compose && "$*" == *'config --hash traefik' ]]; then echo 'traefik mockhash'; return 0; fi
  if [[ "$1" == compose && "$*" == *'config --hash docker-socket-proxy-readonly' ]]; then echo 'docker-socket-proxy-readonly mockhash'; return 0; fi
  if [[ "$1" == inspect && "${2:-}" == -f ]]; then echo unhealthy; return 0; fi
  if [[ "$1" == inspect ]]; then return 1; fi
  if [[ -n "$ROLLOUT_FAIL" && "$*" == *"$ROLLOUT_FAIL" ]]; then return 1; fi
  return 0
}
export -f docker
curl() {
  local role=dashboard
  [[ "$*" == *api.aetherhost.app* || "$*" == *api.test* ]] && role=api
  printf 'HTTP/1.1 200 OK\r\n'
  if [[ ! -f "${ROLLOUT_TEST_LOG}.aetherhost-${role}-standby" && "$ROLLOUT_ROUTE_FAIL" != "$role-standby" ]] || [[ -f "${ROLLOUT_TEST_LOG}.aetherhost-${role}-standby" && "$ROLLOUT_ROUTE_FAIL" == "$role-primary" ]]; then
    printf 'X-AetherHost-Rollout: %s-standby\r\n' "$role"
  fi
  printf '\r\n200'
}
export -f curl
sleep() { :; }
export -f sleep
cd "$root"
bash deploy/rollout-control-plane.sh >/dev/null
node - "$ROLLOUT_TEST_LOG" <<'NODE'
const fs = require('fs');
const calls = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n');
const find = (s) => calls.findIndex(x => x.endsWith(s));
const order = [
  'up -d --no-deps --no-build --wait --wait-timeout 180 api-standby',
  'up -d --no-deps --no-build --wait --wait-timeout 180 dashboard-standby',
  'up -d --no-deps --no-build --wait --wait-timeout 180 api',
  'up -d --no-deps --no-build --wait --wait-timeout 180 dashboard',
  'exec aetherhost-dashboard-standby touch /tmp/aether-rollout-drain',
  'stop -t 15 dashboard-standby',
  'exec aetherhost-api-standby touch /tmp/aether-rollout-drain',
  'stop -t 15 api-standby',
];
let previous = -1;
for (const s of order) { const index = find(s); if (index <= previous) throw new Error(`missing or out-of-order: ${s}`); previous = index; }
if (calls.some(x => x.includes('--remove-orphans') || x.includes('up -d') && (x.endsWith(' traefik') || x.endsWith(' docker-socket-proxy-readonly')))) throw new Error('unexpected proxy or orphan removal');
NODE
for failure in 'up -d --no-deps --no-build --wait --wait-timeout 180 api-standby' 'up -d --no-deps --no-build --wait --wait-timeout 180 dashboard-standby' 'up -d --no-deps --no-build --wait --wait-timeout 180 api'; do
  : > "$ROLLOUT_TEST_LOG"
  rm -f "${ROLLOUT_TEST_LOG}.aetherhost-dashboard-standby" "${ROLLOUT_TEST_LOG}.aetherhost-api-standby"
  export ROLLOUT_FAIL="$failure"
  if bash deploy/rollout-control-plane.sh >/dev/null 2>&1; then echo "Expected failure: $failure" >&2; exit 1; fi
  if ! grep -Fq "$failure" "$ROLLOUT_TEST_LOG"; then echo "Did not reach expected failure: $failure" >&2; exit 1; fi
  if grep -Eq '(^| )stop -t 15 (dashboard-standby|api-standby)|(^| )rm -f dashboard-standby api-standby' "$ROLLOUT_TEST_LOG"; then
    echo 'A failed rollout removed standbys' >&2; exit 1
  fi
done
export ROLLOUT_FAIL=''
for failure in api-standby dashboard-primary; do
  : > "$ROLLOUT_TEST_LOG"
  rm -f "${ROLLOUT_TEST_LOG}.aetherhost-dashboard-standby" "${ROLLOUT_TEST_LOG}.aetherhost-api-standby"
  export ROLLOUT_ROUTE_FAIL="$failure"
  if bash deploy/rollout-control-plane.sh >/dev/null 2>&1; then echo "Expected route failure: $failure" >&2; exit 1; fi
  if [[ "$failure" == api-standby ]] && grep -Eq 'up -d --no-deps --no-build --wait --wait-timeout 180 api$' "$ROLLOUT_TEST_LOG"; then
    echo 'Primary API was replaced without verified standby routing' >&2; exit 1
  fi
  if [[ "$failure" == dashboard-primary ]] && ! grep -Fq 'exec aetherhost-dashboard-standby rm -f /tmp/aether-rollout-drain' "$ROLLOUT_TEST_LOG"; then
    echo 'Unverified primary did not cause standby restoration' >&2; exit 1
  fi
done
export ROLLOUT_ROUTE_FAIL='' ROLLOUT_EDGE_DRIFT=1
: > "$ROLLOUT_TEST_LOG"
if bash deploy/rollout-control-plane.sh --preflight >/dev/null 2>&1; then echo 'Expected edge drift to fail preflight' >&2; exit 1; fi
if grep -Fq ' up -d ' "$ROLLOUT_TEST_LOG"; then echo 'Edge drift unexpectedly started containers' >&2; exit 1; fi
echo 'PASS rollout order and failure preservation'
