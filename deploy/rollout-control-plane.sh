#!/usr/bin/env bash
# Run only from the root-owned production checkout, under the deployment lock.
# On failure, leave standby containers in place for an operator to investigate.
set -euo pipefail
base=(docker compose -p aetherhost -f docker-compose.prod.yml)
standby=("${base[@]}" -f deploy/control-plane-standby.yml)

# Probe Traefik directly on the origin, not merely the container healthchecks.
# A temporary response header proves which router handled the request. The
# test-only endpoint is restricted to the explicitly isolated CI fixture.
verify_route() {
  local role="$1" expected="$2" host path output code marker successes=0
  if [[ "$role" == api ]]; then host=api.aetherhost.app; path=/v1/ready; else host=aetherhost.app; path=/docs; fi
  for attempt in {1..30}; do
    if [[ "${CI:-}" == true && "${AETHER_ISOLATED_ROLLOUT_TEST:-}" == 1 ]]; then
      if [[ "$role" == api ]]; then host=api.test; else host=dashboard.test; fi
      output="$(curl -sS --noproxy '*' --max-time 5 -H "Host: $host" -D - -o /dev/null -w '\n%{http_code}' "http://127.0.0.1:${AETHER_ROLLOUT_TEST_PORT:?}$path" 2>/dev/null || true)"
    else
      output="$(curl -sS --noproxy '*' --max-time 5 --resolve "$host:443:127.0.0.1" -D - -o /dev/null -w '\n%{http_code}' "https://$host$path" 2>/dev/null || true)"
    fi
    code="${output##*$'\n'}"
    marker="$(printf '%s\n' "$output" | awk 'BEGIN{IGNORECASE=1} tolower($0) ~ /^x-aetherhost-rollout:/ {sub(/^[^:]*:[[:space:]]*/, ""); gsub(/\r/, ""); print; exit}')"
    if [[ "$code" == 200 && ( "$expected" == standby && "$marker" == "$role-standby" || "$expected" == primary && -z "$marker" ) ]]; then
      successes=$((successes + 1))
      [[ "$successes" -ge 2 ]] && return 0
    else
      successes=0
    fi
    sleep 1
  done
  echo "Traefik $role route did not reach the expected $expected service" >&2
  return 1
}

for name in aetherhost-api-standby aetherhost-dashboard-standby; do
  if docker inspect "$name" >/dev/null 2>&1; then
    echo "Existing standby $name requires investigation; refusing another rollout" >&2
    exit 1
  fi
done
# An application rollout must never silently skip a pending edge configuration
# change. Such a change needs a separate, explicitly planned edge rollout.
for pair in 'traefik:aetherhost-traefik' 'docker-socket-proxy-readonly:aetherhost-docker-proxy-readonly'; do
  service="${pair%%:*}"
  container="${pair#*:}"
  expected="$("${base[@]}" config --hash "$service" | awk -v service="$service" '$1 == service {print $2}')"
  actual="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$container")"
  [[ -n "$expected" && "$actual" == "$expected" ]] || { echo "Edge configuration for $service differs; separate rollout required" >&2; exit 1; }
done
# A healthy original is required. Never remove a previous emergency standby.
docker exec aetherhost-api wget -q --spider http://127.0.0.1:3000/v1/ready
docker exec aetherhost-dashboard wget -q --spider http://127.0.0.1:3000/docs
"${standby[@]}" config --quiet
if [[ "${1:-}" == --preflight ]]; then exit 0; fi

echo 'Starting API standby without replacing the live API'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 api-standby
docker exec aetherhost-api-standby wget -q --spider http://127.0.0.1:3000/v1/ready
verify_route api standby
echo 'Starting dashboard standby without replacing the live dashboard'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 dashboard-standby
docker exec aetherhost-dashboard-standby wget -q --spider http://127.0.0.1:3000/docs
verify_route dashboard standby

# Verified standbys have separate, higher-priority routers.
echo 'Replacing the primary API while the standby remains available'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 api
docker exec aetherhost-api wget -q --spider http://127.0.0.1:3000/v1/ready
echo 'Replacing the primary dashboard while the standby remains available'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 dashboard
docker exec aetherhost-dashboard wget -q --spider http://127.0.0.1:3000/docs

# Do not change the ingress proxy or socket proxy during a normal application
# rollout; restarting either can remove routes for all hosted applications.
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 agent
echo 'Removing temporary standbys after primary readiness'
drain_standby() {
  local container="$1" service="$2" role="$3" state=''
  # Make the healthcheck fail before stopping the app. Traefik should remove
  # this higher-priority router and fall back to the healthy primary router.
  docker exec "$container" touch /tmp/aether-rollout-drain
  for attempt in {1..30}; do
    state="$(docker inspect -f '{{.State.Health.Status}}' "$container")"
    [[ "$state" == unhealthy ]] && break
    sleep 1
  done
  [[ "$state" == unhealthy ]] || { echo "Unable to drain $container" >&2; return 1; }
  if ! verify_route "$role" primary; then
    # Restore the standby route for recovery; never stop it on a failed probe.
    docker exec "$container" rm -f /tmp/aether-rollout-drain || true
    return 1
  fi
  sleep 5
  "${standby[@]}" stop -t 15 "$service"
}
# The standby dashboard depends on the standby API, so drain it first.
drain_standby aetherhost-dashboard-standby dashboard-standby dashboard
drain_standby aetherhost-api-standby api-standby api
"${standby[@]}" rm -f dashboard-standby api-standby
