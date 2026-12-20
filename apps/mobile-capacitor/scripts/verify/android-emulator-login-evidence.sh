#!/usr/bin/env bash
# Bundled-login evidence self-test on the Android x86_64 emulator.
#
# Loads the login-evidence APK (built from `apps/web/src/mobile-selftest/login-evidence`
# with the real AuthApp/WebAuthView/MobileServerPicker), which runs against a throwaway
# CI backend reached through `adb reverse`, asserts the four required login-page surfaces
# (footer server entry, server switch, GitHub entry + device-auth mechanism, email
# register/sign-in), and streams its results to logcat as `[login-evidence] ...`.
#
# Any failing assertion makes this script exit non-zero and keeps logcat + screenshots as
# artifacts. Run inside reactivecircus/android-emulator-runner as a single script command.
set -euo pipefail

OUT="apps/mobile-capacitor/.selftest-evidence/android-ci"
mkdir -p "$OUT"
APK="${LOGIN_APK:-apps/mobile-capacitor/android/app/build/outputs/apk/debug/app-debug.apk}"
SERIAL="${ANDROID_SERIAL:-emulator-5554}"
ADB=(adb -s "$SERIAL")
BACKEND_URL="${LOGIN_EVIDENCE_BACKEND_URL:-http://localhost:3000}"

install_apk() {
  local start now attempt=0
  start=$(date +%s)
  while :; do
    attempt=$((attempt + 1))
    echo "[login-evidence] install attempt ${attempt} (${APK})"
    if "${ADB[@]}" install -r "$APK"; then
      return 0
    fi
    now=$(date +%s)
    if [ $((now - start)) -ge 600 ]; then
      return 1
    fi
    sleep 15
    "${ADB[@]}" wait-for-device || true
  done
}

if ! install_apk; then
  echo "[login-evidence] APK installation failed after retry window"
  "${ADB[@]}" logcat -d -v brief | grep -E "AndroidRuntime|PackageManager|Broken pipe" | tail -80 || true
  exit 1
fi

# Make the throwaway backend reachable from the emulator as http://localhost:3000.
if ! "${ADB[@]}" reverse "tcp:3000" "tcp:3000" >/dev/null 2>&1; then
  echo "[login-evidence] adb reverse tcp:3000 failed; backend at ${BACKEND_URL} unreachable from device"
  exit 1
fi

# Callback mechanism probe: the GitHub device-authorization return intent should resolve to
# our activity (AndroidManifest `<data android:scheme="memoflow" ... path="/device-complete" />`).
# Source-level manifest wiring is asserted deterministically by the workflow assert step; this
# runtime probe is informational (some Android images word `cmd package resolve-activity`
# differently) so it never masks the hard assertions.
CALLBACK="$("${ADB[@]}" shell cmd package resolve-activity --brief -a android.intent.action.VIEW \
  -d 'memoflow://auth/device-complete' 2>/dev/null | tail -1 | tr -d '\r' || true)"
echo "[login-evidence] callback intent probe: ${CALLBACK}"
if ! echo "$CALLBACK" | grep -q 'top.bakersean.memoflow'; then
  echo "[login-evidence] warning: callback intent probe did not resolve on this image (source manifest asserted separately)"
fi

"${ADB[@]}" logcat -c >/dev/null 2>&1 || true
LOG_FILE="$OUT/logcat-login.txt"
"${ADB[@]}" logcat -v brief > "$LOG_FILE" 2>&1 &
LOGCAT_PID=$!

reset_launch_window() {
  "${ADB[@]}" shell am force-stop top.bakersean.memoflow >/dev/null 2>&1 || true
}

ok=0
screenshot_taken=0
reset_launch_window
start=$(date +%s)
next_try=0
while :; do
  now=$(date +%s)
  if [ "$now" -ge "$next_try" ]; then
    out=$("${ADB[@]}" shell am start -n top.bakersean.memoflow/.MainActivity 2>&1)
    if echo "$out" | grep -q 'Starting: Intent' && ! echo "$out" | grep -q 'Error'; then
      echo "[login-evidence] launch sent"
      # Once the activity has started, do not re-launch it (a second start can reload the
      # page and lose in-flight assertions); wait the whole remaining window instead.
      next_try=$((now + 900))
    else
      echo "[login-evidence] launch not ready: $(echo "$out" | grep -m 3 -E 'Error|Starting|Exception' || true)"
      "${ADB[@]}" shell input keyevent 82 >/dev/null 2>&1 || true
      next_try=$((now + 15))
    fi
  fi

  if [ "$screenshot_taken" -eq 0 ] && grep -q 'login-evidence] phase1 ready' "$LOG_FILE" 2>/dev/null; then
    "${ADB[@]}" exec-out screencap -p > "$OUT/login-evidence-first.png" || true
    screenshot_taken=1
  fi

  if grep -q 'login-evidence] done passed=true' "$LOG_FILE" 2>/dev/null; then
    ok=1
    break
  fi
  if grep -q 'login-evidence] done passed=false' "$LOG_FILE" 2>/dev/null; then
    break
  fi

  now=$(date +%s)
  if [ $((now - start)) -ge 600 ]; then
    break
  fi
  sleep 2
done

kill "$LOGCAT_PID" 2>/dev/null || true
wait "$LOGCAT_PID" 2>/dev/null || true
"${ADB[@]}" exec-out screencap -p > "$OUT/login-evidence-final.png" || true

if [ "$ok" -ne 1 ]; then
  echo "[login-evidence] self-test did not pass"
  grep -E 'login-evidence|Capacitor/Console|AndroidRuntime' "$LOG_FILE" | tail -120 || true
  echo "[login-evidence] runtime error/console lines:"
  grep -E 'E/Capacitor/Console|unhandled|window-error|vue-error|TypeError|ReferenceError' "$LOG_FILE" | tail -60 || true
  echo "[login-evidence] api-proxy.log tail:"
  tail -40 "$OUT/api-proxy.log" 2>/dev/null || true
  exit 1
fi

grep -E 'login-evidence\] done|login-evidence\] phase' "$LOG_FILE" | tail -40 || true
echo "[login-evidence] passed (footer server entry, server switch, GitHub entry + device auth, email register/sign-in)"
