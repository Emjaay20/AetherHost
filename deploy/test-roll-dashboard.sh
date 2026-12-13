#!/usr/bin/env bash
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export LOG="$work/log"
docker() {
  echo "$*" >> "$LOG"
  [[ $1 != inspect ]]
}
sleep() { :; }
curl() {
  if [[ $* == *'Probe: primary'* || $(tail -1 "$LOG") == *'rm -sf'* ]]; then
    [[ $CASE != primary ]] || return 1
    echo 'HTTP/2 200 OK'
  else
    [[ $CASE != bridge ]] || return 1
    printf 'HTTP/2 200 OK\nX-Aether-Bridge: active\n'
  fi
}
export -f docker sleep curl
for CASE in bridge primary success; do
  export CASE
  : > "$LOG"
  if bash deploy/roll-dashboard.sh; then
    [[ $CASE == success ]]
    grep -q 'rm -sf dashboard-bridge' "$LOG"
  else
    [[ $CASE != success ]]
    if grep -q 'rm -sf' "$LOG"; then exit 1; fi
    if [[ $CASE == bridge ]]; then
      if grep -q '120 dashboard$' "$LOG"; then exit 1; fi
    else
      grep -q '120 dashboard$' "$LOG"
    fi
  fi
  echo "PASS $CASE"
done
