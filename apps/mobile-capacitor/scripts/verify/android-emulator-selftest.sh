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

"${ADB[@]}" install -r "$APK"
"${ADB[@]}" logcat -c
"${ADB[@]}" shell am start -n top.bakersean.memoflow/.MainActivity

wait_for_self_test() {
  local log_file="$1"
  local require_persisted="$2"
  local ok=0
  for _ in $(seq 1 150); do
    "${ADB[@]}" logcat -d -v brief > "$log_file" || true
    if grep -q 'mobile-selftest] done passed=true' "$log_file"; then
      if [ "$require_persisted" != "true" ] || grep -q 'persistedMarkerBeforeWrite=true' "$log_file"; then
        ok=1
        break
      fi
    fi
    sleep 2
  done
  echo "$ok"
}

FIRST_OK="$(wait_for_self_test "$OUT/logcat-first.txt" false)"
"${ADB[@]}" exec-out screencap -p > "$OUT/screenshot-first.png" || true
if [ "$FIRST_OK" != "1" ]; then
  echo "first launch self-test did not pass"
  grep -E 'mobile-selftest|Capacitor/Console|AndroidRuntime' "$OUT/logcat-first.txt" | tail -80 || true
  exit 1
fi

"${ADB[@]}" shell am force-stop top.bakersean.memoflow
sleep 2
"${ADB[@]}" logcat -c
"${ADB[@]}" shell am start -n top.bakersean.memoflow/.MainActivity

SECOND_OK="$(wait_for_self_test "$OUT/logcat-second.txt" true)"
"${ADB[@]}" exec-out screencap -p > "$OUT/screenshot-second.png" || true
if [ "$SECOND_OK" != "1" ]; then
  echo "relaunch self-test did not pass with persisted marker"
  grep -E 'mobile-selftest|Capacitor/Console|AndroidRuntime' "$OUT/logcat-second.txt" | tail -80 || true
  exit 1
fi

echo "[android-selftest] first launch + force-stop relaunch passed (persisted marker verified)"
