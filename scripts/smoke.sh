#!/usr/bin/env bash
# HTTP smoke test for a running API. It only reads, so it can run against any environment.
# Usage: scripts/smoke.sh <api-url> <origin that the API allows>
set -euo pipefail

usage='usage: smoke.sh <api-url> <allowed-origin>'
api=${1:?$usage}
api=${api%/}
origin=${2:?$usage}

fail() {
  echo "smoke test failed: $1" >&2
  exit 1
}

request() {
  curl -sS --max-time 10 "$@"
}

# A fresh instance needs a moment before it answers.
status=''
for _ in $(seq 1 30); do
  if status=$(request -f "$api/status" 2>/dev/null); then break; fi
  sleep 2
done
[[ $status == *'db is ok'* ]] || fail "/status did not report a working database"

list=$(request -f -H 'X-organisation: smoke-test' "$api/speakerList") || fail "/speakerList did not answer"
[[ $list == '['*']' ]] || fail "/speakerList did not return a list"

preflight=$(request -D - -o /dev/null -X OPTIONS \
  -H "Origin: $origin" \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: x-organisation' \
  "$api/speakerList")
grep -qiF "access-control-allow-origin: $origin" <<<"$preflight" || fail "origin $origin is not allowed"

code=$(request -o /dev/null -w '%{http_code}' -H 'Origin: https://smoke-test.invalid' "$api/status")
[[ $code == 403 ]] || fail "an unknown origin got $code, expected 403"

echo "smoke test passed: $api"
