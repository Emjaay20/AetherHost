#!/usr/bin/env bash
# Destructive fixture setup at production-like paths, permitted ONLY on a
# fresh GitHub-hosted CI runner. The runner itself is discarded afterwards.
set -euo pipefail
[[ "${CI:-}" == true && "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${AETHER_ISOLATED_BOOTSTRAP_TEST:-}" == 1 ]] || { echo 'Requires a fresh GitHub-hosted runner' >&2; exit 2; }
for path in /srv/aetherhost /usr/local/lib/aetherhost /etc/aetherhost /run/lock/aetherhost; do
  [[ ! -e "$path" ]] || { echo "Refusing existing path: $path" >&2; exit 1; }
done
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
base=1085aa4739b72a691f17663d05dee3de1696465b
git -C "$root" fetch --no-tags --depth=1 origin "$base" >/dev/null
mkdir -p "$tmp/source/deploy" "$tmp/fake-bin"
git -C "$tmp/source" init -q -b main
git -C "$tmp/source" config user.email fixture@example.invalid
git -C "$tmp/source" config user.name fixture
git -C "$root" show "$base:deploy/deploy-production.sh" > "$tmp/source/deploy/deploy-production.sh"
chmod 755 "$tmp/source/deploy/deploy-production.sh"
git -C "$tmp/source" add deploy/deploy-production.sh
git -C "$tmp/source" commit -qm baseline
git clone -q --bare "$tmp/source" "$tmp/remote.git"
sudo chown -R root:root "$tmp/remote.git"
sudo mkdir -p /srv/aetherhost /usr/local/lib/aetherhost
sudo git clone -q "$tmp/remote.git" /srv/aetherhost/control

cp "$root/deploy/deploy-production.sh" "$tmp/source/deploy/deploy-production.sh"
cp "$root/deploy/tests/bootstrap-fixture/verify-image.sh" "$tmp/source/deploy/verify-image.sh"
cp "$root/deploy/tests/bootstrap-fixture/rollout-control-plane.sh" "$tmp/source/deploy/rollout-control-plane.sh"
cp "$root/deploy/tests/bootstrap-fixture/install-timers.sh" "$tmp/source/deploy/install-operations-timers.sh"
cp "$root/deploy/tests/bootstrap-fixture/install-timers.sh" "$tmp/source/deploy/install-security-timers.sh"
mkdir -p "$tmp/source/scripts/security"
cp "$root/deploy/tests/bootstrap-fixture/collect-runtime-evidence.py" "$tmp/source/scripts/security/collect-runtime-evidence.py"
touch "$tmp/source/docker-compose.prod.yml"
git -C "$tmp/source" add .
git -C "$tmp/source" commit -qm candidate
revision="$(git -C "$tmp/source" rev-parse HEAD)"
sudo git -c "safe.directory=$tmp/source" -C "$tmp/source" push -q "$tmp/remote.git" HEAD:main

# Stage exactly the candidate entrypoint at both paths. The deployed old
# entrypoint's existing bootstrap branch verifies this match and restores its
# tracked file before executing the root-owned helper.
sudo install -o root -g root -m 0750 "$root/deploy/deploy-production.sh" /usr/local/lib/aetherhost/deploy-production-bootstrap.sh
sudo install -o root -g root -m 0755 "$root/deploy/deploy-production.sh" /srv/aetherhost/control/deploy/deploy-production.sh
cp "$root/deploy/tests/bootstrap-fixture/docker" "$tmp/fake-bin/docker"
chmod 755 "$tmp/fake-bin/docker"
log="$tmp/bootstrap.log"
sudo env PATH="$tmp/fake-bin:$PATH" BOOTSTRAP_TEST_LOG="$log" /srv/aetherhost/control/deploy/deploy-production.sh "$revision"
[[ "$(sudo git -C /srv/aetherhost/control rev-parse HEAD)" == "$revision" ]]
grep -Fx 'rollout --preflight' "$log" >/dev/null
grep -Fx 'rollout start' "$log" >/dev/null
if grep -F -- '--remove-orphans' "$log" >/dev/null; then echo 'Legacy in-place rollout was called' >&2; exit 1; fi
echo 'PASS: old entrypoint safely transitions to the candidate bootstrap and staged rollout'
