#!/usr/bin/env bash
set -euo pipefail
printf 'rollout %s\n' "${1:-start}" >> "${BOOTSTRAP_TEST_LOG:?}"
