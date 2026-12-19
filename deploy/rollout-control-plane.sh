#!/usr/bin/env bash
# Run only from the root-owned production checkout, under the deployment lock.
# On failure, leave standby containers in place for an operator to investigate.
set -euo pipefail
base=(docker compose -p aetherhost -f docker-compose.prod.yml)
standby=("${base[@]}" -f deploy/control-plane-standby.yml)

for name in aetherhost-api-standby aetherhost-dashboard-standby; do
  if docker inspect "$name" >/dev/null 2>&1; then
    echo "Existing standby $name requires investigation; refusing another rollout" >&2
    exit 1
  fi
done
# A healthy original is required. Never remove a previous emergency standby.
docker exec aetherhost-api wget -q --spider http://127.0.0.1:3000/v1/ready
docker exec aetherhost-dashboard wget -q --spider http://127.0.0.1:3000/docs
"${standby[@]}" config --quiet

echo 'Starting API standby without replacing the live API'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 api-standby
docker exec aetherhost-api-standby wget -q --spider http://127.0.0.1:3000/v1/ready
echo 'Starting dashboard standby without replacing the live dashboard'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 dashboard-standby
docker exec aetherhost-dashboard-standby wget -q --spider http://127.0.0.1:3000/docs

# Healthy standbys have separate, higher-priority routers. Allow the provider
# time to observe both containers before replacing the primaries.
sleep 5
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
  local container="$1" service="$2" state=''
  # Make the healthcheck fail before stopping the app. Traefik should remove
  # this higher-priority router and fall back to the healthy primary router.
  docker exec "$container" touch /tmp/aether-rollout-drain
  for attempt in {1..30}; do
    state="$(docker inspect -f '{{.State.Health.Status}}' "$container")"
    [[ "$state" == unhealthy ]] && break
    sleep 1
  done
  [[ "$state" == unhealthy ]] || { echo "Unable to drain $container" >&2; return 1; }
  sleep 5
  "${standby[@]}" stop -t 15 "$service"
}
# The standby dashboard depends on the standby API, so drain it first.
drain_standby aetherhost-dashboard-standby dashboard-standby
drain_standby aetherhost-api-standby api-standby
"${standby[@]}" rm -f dashboard-standby api-standby
