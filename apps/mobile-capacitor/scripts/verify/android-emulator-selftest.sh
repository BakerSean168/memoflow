#!/usr/bin/env bash
# #1688 Android x86_64 emulator self-test (first launch + force-stop relaunch).
# Run inside reactivecircus/android-emulator-runner as a single script command;
# the action executes each raw line separately, so shell state must live here.
set -euo pipefail

OUT="apps/mobile-capacitor/.selftest-evidence/android-ci"
mkdir -p "$OUT"
APK="apps/mobile-capacitor/android/app/build/outputs/apk/debug/app-debug.apk"
SERIAL="${ANDROID_SERIAL:-emulator-5554}"
ADB=(adb -s "$SERIAL")

wait_for_package_manager() {
  for _ in $(seq 1 120); do
    if "${ADB[@]}" shell pm path android 2>/dev/null | grep -q '^package:'; then
      return 0
    fi
    sleep 3
  done
  return 1
}

install_apk() {
  for attempt in 1 2 3 4 5; do
    echo "[android-selftest] install attempt ${attempt}"
    if "${ADB[@]}" install -r "$APK"; then
      return 0
    fi
    sleep 10
    "${ADB[@]}" wait-for-device || true
  done
  return 1
}

if ! wait_for_package_manager; then
  echo "Android package manager did not become ready"
  "${ADB[@]}" logcat -d -v brief | grep -E 'AndroidRuntime|SystemServer|Watchdog' | tail -80 || true
  exit 1
fi
if ! install_apk; then
  echo "APK installation failed"
  "${ADB[@]}" logcat -d -v brief | grep -E 'AndroidRuntime|PackageManager|Broken pipe' | tail -80 || true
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
  "${ADB[@]}" shell am start -n top.bakersean.memoflow/.MainActivity >/dev/null
  local ok=0
  for _ in $(seq 1 180); do
    if grep -q 'mobile-selftest] done passed=true' "$log_file" 2>/dev/null; then
      if [ "$require_persisted" != "true" ] || grep -q 'persistedMarkerBeforeWrite=true' "$log_file"; then
        ok=1
        break
      fi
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
