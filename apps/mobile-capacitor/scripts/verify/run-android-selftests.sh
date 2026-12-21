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
# This throwaway lane asserts immediate sessions for both sign-up and sign-in.
# The shared e2e lane pins verification=1 for captured-mailbox flows (#1781);
# opt this isolated backend into immediate sessions explicitly.
export E2E_IMMEDIATE_AUTH_SESSION=1
export AUTH_REQUIRE_EMAIL_VERIFICATION=0
# Keep localhost out of the env allowlist to exercise the built-in bundled origins.
export CORS_ORIGIN=http://localhost:5173
export API_HOST=0.0.0.0
export API_PORT=3002
export E2E_API_BASE_URL=http://127.0.0.1:3002
export AUTH_BASE_URL="${AUTH_BASE_URL:-http://127.0.0.1:3000/api/auth}"
export MEMOFLOW_WEB_URL="${MEMOFLOW_WEB_URL:-http://localhost:5173}"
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
  if curl -fsS http://127.0.0.1:3002/healthz >/dev/null 2>&1 ||
    curl -fsS http://localhost:3002/healthz >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" -ne 1 ]; then
  echo "[android-selftests] throwaway test backend did not become ready on :3002"
  (command -v ss >/dev/null 2>&1 && ss -ltnp | grep ':3000' || true)
  curl -v --max-time 5 http://127.0.0.1:3002/healthz 2>&1 || true
  tail -100 "$API_LOG" || true
  exit 1
fi
echo "[android-selftests] throwaway test backend ready"
echo "[android-selftests] starting request logger on :3000 -> :3002"
PROXY_LOG="$OUT/api-proxy.log"
nohup node ./apps/mobile-capacitor/scripts/verify/selftest-api-proxy.mjs 3000 3002 \
  > "$ROOT/$PROXY_LOG" 2>&1 &
echo $! > "$OUT/api-proxy.pid"
proxy_ready=0
for _ in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1; then
    proxy_ready=1
    break
  fi
  sleep 1
done
if [ "$proxy_ready" -ne 1 ]; then
  echo "[android-selftests] request logger did not become ready on :3000"
  tail -100 "$PROXY_LOG" || true
  exit 1
fi
echo "[android-selftests] request logger ready"
echo "[android-selftests] === PowerSync / SQLite self-test ==="
bash apps/mobile-capacitor/scripts/verify/android-emulator-selftest.sh

echo "[android-selftests] === bundled login-page evidence ==="
bash apps/mobile-capacitor/scripts/verify/android-emulator-login-evidence.sh

for method in OPTIONS POST; do
  grep -E "^$method /api/auth/sign-up/email https://localhost 2[0-9]{2}$" "$PROXY_LOG"
done
echo "[android-selftests] all Android emulator self-tests passed"
