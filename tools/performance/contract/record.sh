#!/bin/sh
# Records the web target, then the mac target, two interleaved sets each, into one directory; meant to run detached.
# Usage: tools/performance/contract/record.sh <absolute out dir> [extra measure flags, e.g. --fixture 30-track]
# Writes <out>/status.json (exit code per target, validity of every set, start and end time) on every exit, and POSTs it to
# $PERF_NOTIFY_URL when that is set.
set -u

OUT=${1:?usage: record.sh <absolute out dir> [flags]}
shift
mkdir -p "$OUT"

PATH="/usr/sbin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
export PATH
AGENT_BROWSER_EXECUTABLE_PATH=/Applications/Helium.app/Contents/MacOS/Helium
export AGENT_BROWSER_EXECUTABLE_PATH

cd "$(dirname "$0")/../../.." || exit 1
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
WEB_EXIT=""
MAC_EXIT=""

# If the status cannot be built, still write and send the exit codes and the error, so whoever waits is woken.
report() {
  if ! ERROR=$(bun tools/performance/contract/record-status.ts "$OUT" "$STARTED" "$WEB_EXIT" "$MAC_EXIT" 2>&1); then
    ERROR=$(printf '%s' "$ERROR" | head -c 1000 | tr '\n"\\' '   ')
    printf '{"startedAt":"%s","exitCodes":{"web":%s,"mac":%s},"statusError":"%s"}' "$STARTED" "${WEB_EXIT:-null}" "${MAC_EXIT:-null}" "$ERROR" > "$OUT/status.json"
  fi
  if [ -n "${PERF_NOTIFY_URL:-}" ]; then
    curl -s --retry 3 --max-time 10 -X POST -H 'content-type: application/json' -d @"$OUT/status.json" "$PERF_NOTIFY_URL"
  fi
}
trap report EXIT

bun run perf:measure:web -- --out "$OUT" --skip-build --sets 2 "$@"
WEB_EXIT=$?
bun run perf:measure:mac -- --out "$OUT" --sets 2 "$@"
MAC_EXIT=$?

[ "$WEB_EXIT" -eq 0 ] && [ "$MAC_EXIT" -eq 0 ]
