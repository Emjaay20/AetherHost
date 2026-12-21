#!/usr/bin/env bash
# Dedicated disposable CI runners only: this deliberately uses production-like
# container names to exercise the unmodified rollout helper.
set -euo pipefail
[[ "${CI:-}" == true && "${AETHER_ISOLATED_ROLLOUT_TEST:-}" == 1 ]] || { echo 'Requires an explicitly isolated CI Docker daemon' >&2; exit 2; }
if [[ -n "$(docker ps -aq --filter label=com.docker.compose.project=aetherhost)" ]]; then echo 'Compose project already exists; refusing test' >&2; exit 1; fi
for name in aetherhost-api aetherhost-dashboard aetherhost-agent aetherhost-traefik aetherhost-docker-proxy-readonly aetherhost-api-standby aetherhost-dashboard-standby; do
  if docker inspect "$name" >/dev/null 2>&1; then echo "Refusing to overwrite $name" >&2; exit 1; fi
done
if docker network inspect rollout-test-net >/dev/null 2>&1; then echo 'Test network already exists' >&2; exit 1; fi
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
started=false
poller=''
cleanup() {
  if [[ -n "$poller" ]]; then kill "$poller" 2>/dev/null || true; wait "$poller" 2>/dev/null || true; fi
  if [[ "$started" == true ]]; then (cd "$tmp" && docker compose -p aetherhost -f docker-compose.prod.yml -f deploy/control-plane-standby.yml down --remove-orphans --volumes >/dev/null 2>&1) || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
cp "$root/deploy/tests/fixture/"* "$tmp/"
mkdir "$tmp/deploy"
cp "$root/deploy/tests/fixture/standby-fixture.yml" "$tmp/deploy/control-plane-standby.yml"
cp "$root/deploy/rollout-control-plane.sh" "$tmp/deploy/"
cd "$tmp"
export ROLLOUT_VERSION=old
started=true
docker compose -p aetherhost -f docker-compose.prod.yml up -d --wait --wait-timeout 120
port="$(docker compose -p aetherhost -f docker-compose.prod.yml port traefik 80 | awk -F: '{print $NF}')"
export AETHER_ROLLOUT_TEST_PORT="$port"
for attempt in {1..60}; do
  if curl -fsS -H 'Host: dashboard.test' "http://127.0.0.1:$port/" >/dev/null && curl -fsS -H 'Host: api.test' "http://127.0.0.1:$port/v1/ready" >/dev/null && curl -fsS -H 'Host: customer.test' "http://127.0.0.1:$port/" >/dev/null; then break; fi
  sleep 1
done
curl -fsS -H 'Host: dashboard.test' "http://127.0.0.1:$port/" >/dev/null
curl -fsS -H 'Host: api.test' "http://127.0.0.1:$port/v1/ready" >/dev/null
curl -fsS -H 'Host: customer.test' "http://127.0.0.1:$port/" >/dev/null
: > "$tmp/errors"
(
  while true; do
    status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 -H 'Host: dashboard.test' "http://127.0.0.1:$port/" 2>/dev/null || true)"
    if [[ "$status" != 200 ]]; then printf '%s dashboard HTTP %s\n' "$(date -u +%FT%TZ)" "$status" >> "$tmp/errors"; fi
    status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 -H 'Host: api.test' "http://127.0.0.1:$port/v1/ready" 2>/dev/null || true)"
    if [[ "$status" != 200 ]]; then printf '%s API HTTP %s\n' "$(date -u +%FT%TZ)" "$status" >> "$tmp/errors"; fi
    status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 -H 'Host: customer.test' "http://127.0.0.1:$port/" 2>/dev/null || true)"
    if [[ "$status" != 200 ]]; then printf '%s customer HTTP %s\n' "$(date -u +%FT%TZ)" "$status" >> "$tmp/errors"; fi
    sleep 0.2
  done
) &
poller=$!
export ROLLOUT_VERSION=new
bash deploy/rollout-control-plane.sh
sleep 3
kill "$poller" 2>/dev/null || true
wait "$poller" 2>/dev/null || true
poller=''
if [[ -s "$tmp/errors" ]]; then cat "$tmp/errors" >&2; exit 1; fi
echo 'PASS: dashboard and API stayed reachable during isolated simulated rollout'
