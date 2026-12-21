#!/usr/bin/env bash
# #1688 Android x86_64 emulator self-test (first launch + force-stop relaunch).
# Run inside reactivecircus/android-emulator-runner as a single script command;
# the action executes each raw line separately, so shell state must live here.
set -euo pipefail

OUT="apps/mobile-capacitor/.selftest-evidence/android-ci"
mkdir -p "$OUT"
APK="${SELFTEST_APK:-apps/mobile-capacitor/android/app/build/outputs/apk/debug/app-debug.apk}"
SERIAL="${ANDROID_SERIAL:-emulator-5554}"
ADB=(adb -s "$SERIAL")

# On slow software-TCG runners the emulator reports boot_completed before the
# system_server's package/activity/settings services finish registering, and a
# streamed install can die mid-transfer with a broken pipe. `adb shell pm` is
# answered host-side, so it is not a readiness signal: retry the install for a
# bounded window instead.
install_apk() {
  local start now attempt=0
  start=$(date +%s)
  while :; do
    attempt=$((attempt + 1))
    echo "[android-selftest] install attempt ${attempt}"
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
  echo "APK installation failed after retry window"
  "${ADB[@]}" logcat -d -v brief | grep -E "AndroidRuntime|PackageManager|Broken pipe" | tail -80 || true
  exit 1
fi

# Stream logcat to a local file once per launch (pulling the whole TCG buffer in
# a polling loop can take ~15s per call). Returns 0 when the expected log lands.
launch_and_wait() {
  local log_file="$1"
  local require_persisted="$2"
  "${ADB[@]}" logcat -c >/dev/null 2>&1 || true
  "${ADB[@]}" logcat -v brief > "$log_file" 2>&1 &
  local logcat_pid=$!
  local ok=0 out start now next_try=0
  start=$(date +%s)
  while :; do
    now=$(date +%s)
    if [ "$now" -ge "$next_try" ]; then
      # Under TCG the user may still be unlocking right after boot and the
      # activity command fails (logged with Error) until the package/user state
      # settles; retry it. A clean start is re-sent only after a 90s grace window.
      out=$("${ADB[@]}" shell am start -n top.bakersean.memoflow/.MainActivity 2>&1)
      now=$(date +%s)
      if echo "$out" | grep -q 'Starting: Intent' && ! echo "$out" | grep -q 'Error'; then
        echo "[android-selftest] launch sent"
        next_try=$((now + 90))
      else
        echo "[android-selftest] launch not ready: $(echo "$out" | grep -m 3 -E 'Error|Starting|Exception' || true)"
        "${ADB[@]}" shell input keyevent 82 >/dev/null 2>&1 || true
        next_try=$((now + 15))
      fi
    fi
    if grep -q 'mobile-selftest] done passed=true' "$log_file" 2>/dev/null; then
      if [ "$require_persisted" != "true" ] || grep -q 'persistedMarkerBeforeWrite=true' "$log_file"; then
        ok=1
        break
      fi
    fi
    now=$(date +%s)
    if [ $((now - start)) -ge 480 ]; then
      break
    fi
    sleep 2
  done
  kill "$logcat_pid" 2>/dev/null || true
  wait "$logcat_pid" 2>/dev/null || true
  return $((1 - ok))
}

if ! launch_and_wait "$OUT/logcat-first.txt" false; then
  echo "first launch self-test did not pass"
  grep -E 'mobile-selftest|Capacitor/Console|AndroidRuntime' "$OUT/logcat-first.txt" | tail -80 || true
  "${ADB[@]}" exec-out screencap -p > "$OUT/screenshot-first.png" || true
  exit 1
fi
"${ADB[@]}" exec-out screencap -p > "$OUT/screenshot-first.png" || true

"${ADB[@]}" shell am force-stop top.bakersean.memoflow
sleep 2

if ! launch_and_wait "$OUT/logcat-second.txt" true; then
  echo "relaunch self-test did not pass with persisted marker"
  grep -E 'mobile-selftest|Capacitor/Console|AndroidRuntime' "$OUT/logcat-second.txt" | tail -80 || true
  "${ADB[@]}" exec-out screencap -p > "$OUT/screenshot-second.png" || true
  exit 1
fi
"${ADB[@]}" exec-out screencap -p > "$OUT/screenshot-second.png" || true

echo "[android-selftest] first launch + force-stop relaunch passed (persisted marker verified)"
