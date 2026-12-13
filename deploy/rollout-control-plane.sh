#!/usr/bin/env bash
# Run only from the root-owned production checkout, under the deployment lock.
# On failure, leave standby containers in place for an operator to investigate.
set -euo pipefail
base=(docker compose -p aetherhost -f docker-compose.prod.yml)
standby=("${base[@]}" -f deploy/control-plane-standby.yml)
dashboard_bridge=("${standby[@]}" -f deploy/control-plane-dashboard-standby-api.yml)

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
"${dashboard_bridge[@]}" config --quiet

echo 'Starting API standby without replacing the live API'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 api-standby
docker exec aetherhost-api-standby wget -q --spider http://127.0.0.1:3000/v1/ready
echo 'Starting dashboard standby without replacing the live dashboard'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 dashboard-standby
docker exec aetherhost-dashboard-standby wget -q --spider http://127.0.0.1:3000/docs

# Keep both dashboards using the healthy standby API while the primary API is
# replaced. Restore the primary dashboard configuration only after API readiness.
echo 'Bridging dashboard API access to the standby'
"${dashboard_bridge[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 dashboard
docker exec aetherhost-dashboard wget -q --spider http://127.0.0.1:3000/docs
echo 'Replacing the primary API while the standby remains available'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 api
docker exec aetherhost-api wget -q --spider http://127.0.0.1:3000/v1/ready
echo 'Restoring the primary dashboard API destination'
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 dashboard
docker exec aetherhost-dashboard wget -q --spider http://127.0.0.1:3000/docs

# Do not change the ingress proxy or socket proxy during a normal application
# rollout; restarting either can remove routes for all hosted applications.
"${standby[@]}" up -d --no-deps --no-build --wait --wait-timeout 180 agent
echo 'Removing temporary standbys after primary readiness'
"${standby[@]}" stop -t 15 dashboard-standby
# Its requests depend on the standby API. Drain it completely before removing
# that API, and allow Traefik's Docker provider to drop the old endpoint.
sleep 5
"${standby[@]}" stop -t 15 api-standby
"${standby[@]}" rm -f dashboard-standby api-standby
