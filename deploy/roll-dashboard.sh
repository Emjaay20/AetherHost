#!/usr/bin/env bash
# Called under the production deployment lock after signature and migration checks.
set -euo pipefail
compose=(docker compose -p aetherhost -f docker-compose.prod.yml --profile rollout)
# Never recreate the shared edge or its discovery proxy during app upgrades.
"${compose[@]}" up -d --no-build --no-recreate docker-socket-proxy-readonly traefik
"${compose[@]}" up -d --no-build --no-deps api agent
for attempt in {1..60}; do
  if docker exec aetherhost-api wget -q -T 3 --spider http://127.0.0.1:3000/v1/ready; then break; fi
  (( attempt < 60 )) || exit 1
  sleep 2
done

probe() {
  local host headers
  local -a args=(-H "X-Aether-Probe: public")
  if [[ $1 == primary ]]; then args=(-H 'X-Aether-Probe: primary'); fi
  for host in aetherhost.app console.aetherhost.app; do
    headers=$(curl --noproxy '*' --resolve "$host:443:127.0.0.1" --max-time 5 \
      -fsS -D - -o /dev/null "${args[@]}" "https://$host/docs") || return 1
    grep -Eq '^HTTP/[^ ]+ 200[[:space:]]' <<< "$headers" || return 1
    if grep -qi '^x-aether-bridge: active' <<< "$headers"; then
      [[ $1 == bridge ]] || return 1
    else
      [[ $1 == primary ]] || return 1
    fi
  done
}
wait_route() {
  for attempt in {1..30}; do
    if probe "$1"; then return 0; fi
    sleep 2
  done
  echo "Dashboard $1 route unavailable. Preserving running containers." >&2
  return 1
}
# A previous interrupted rollout may still depend on its bridge.
if docker inspect aetherhost-dashboard-bridge >/dev/null 2>&1; then
  wait_route primary
  "${compose[@]}" rm -sf dashboard-bridge
fi
"${compose[@]}" up -d --no-build --no-deps --wait --wait-timeout 120 dashboard-bridge
wait_route bridge
sleep 10
# On failure leave the verified bridge serving traffic for operator recovery.
"${compose[@]}" up -d --no-build --no-deps --wait --wait-timeout 120 dashboard
wait_route primary
"${compose[@]}" rm -sf dashboard-bridge
wait_route primary
