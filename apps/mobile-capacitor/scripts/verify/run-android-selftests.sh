#!/usr/bin/env bash
# Orchestrates the whole Android emulator self-test run in one emulator session:
#   1. start the repository's throwaway e2e test backend (reuses
#      apps/web/e2e/helpers/start-api-server.ts — the same lane `web:e2e` uses),
#   2. run the existing PowerSync/SQLite self-test APK,
#   3. run the bundled-login evidence APK against that backend.
#
# Invoked by reactivecircus/android-emulator-runner as its single `script`.
# Required env (set by the workflow step): SELFTEST_APK, LOGIN_APK, and the backend
# env used by the e2e lane (DATABASE_URL, JWT_SECRET, AUTH_BASE_URL, MEMOFLOW_WEB_URL, ...).
set -euo pipefail

ROOT="$(pwd)"
OUT="apps/mobile-capacitor/.selftest-evidence/android-ci"
mkdir -p "$OUT"
API_LOG="$OUT/api-server.log"

echo "[android-selftests] starting throwaway e2e test backend (apps/web/e2e/helpers/start-api-server.ts)"
export E2E_PREBUILT_ARTIFACT=1
# Ensure the throwaway backend trusts the bundled selftest WebView origin and its
# IPv4 loopback API/auth URLs even if the emulator-runner step does not propagate
# step env to this script.
export CORS_ORIGIN="http://localhost,https://localhost${CORS_ORIGIN:+,$CORS_ORIGIN}"
export AUTH_BASE_URL="${AUTH_BASE_URL:-http://127.0.0.1:3000/api/auth}"
export MEMOFLOW_WEB_URL="${MEMOFLOW_WEB_URL:-https://localhost}"
echo "[android-selftests] backend CORS_ORIGIN=$CORS_ORIGIN"
(
  cd apps/web
  # Invoke the built-in tsx directly (not through pnpm exec) so the exported
  # env above reaches the API process untouched.
  nohup node ../../node_modules/tsx/dist/cli.mjs ./e2e/helpers/start-api-server.ts \
    > "$ROOT/$API_LOG" 2>&1 &
  echo $! > "$ROOT/$OUT/api-server.pid"
)
ready=0
for _ in $(seq 1 150); do
  if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1 ||
    curl -fsS http://localhost:3000/healthz >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then
  echo "[android-selftests] throwaway test backend did not become ready on :3000"
  (command -v ss >/dev/null 2>&1 && ss -ltnp | grep ':3000' || true)
  curl -v --max-time 5 http://127.0.0.1:3000/healthz 2>&1 || true
  tail -100 "$API_LOG" || true
  exit 1
fi
echo "[android-selftests] throwaway test backend ready"
# Verify the backend actually trusts the bundled WebView origin before spending
# the emulator run on it. (Fail fast with the response headers on mismatch.)
CORS_PROBE="$(curl -isS -X OPTIONS http://127.0.0.1:3000/api/auth/device/code \
  -H 'Origin: http://localhost' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type' 2>&1 || true)"
if ! echo "$CORS_PROBE" | grep -qi 'Access-Control-Allow-Origin: http://localhost'; then
  echo "[android-selftests] backend preflight does not allow http://localhost:"
  echo "$CORS_PROBE" | head -30
  exit 1
fi
echo "[android-selftests] backend CORS allowlist OK for http://localhost"
curl -fsS http://127.0.0.1:3000/api/auth/capabilities ||
  curl -fsS http://localhost:3000/api/auth/capabilities ||
  true
echo

echo "[android-selftests] === PowerSync / SQLite self-test ==="
bash apps/mobile-capacitor/scripts/verify/android-emulator-selftest.sh

echo "[android-selftests] === bundled login-page evidence ==="
bash apps/mobile-capacitor/scripts/verify/android-emulator-login-evidence.sh

echo "[android-selftests] all Android emulator self-tests passed"
