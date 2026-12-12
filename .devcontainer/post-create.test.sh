#!/usr/bin/env bash
set -euo pipefail

# Isolated regression checks: never install packages or touch workspace dependencies.
script="$(cd "$(dirname "$0")" && pwd)/post-create.sh"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
export FIXTURE_ROOT="$fixture"
mkdir -p "$fixture/bin" "$fixture/node_modules"
cat > "$fixture/bin/git" <<'MOCK'
#!/usr/bin/env bash
printf '%s\n' "$FIXTURE_ROOT"
MOCK
cat > "$fixture/bin/node" <<'MOCK'
#!/usr/bin/env bash
case "$1" in
  -p) echo '11.20.0' ;;
  --version) echo 'v22.20.0' ;;
  -e) exit 0 ;;
  *) exit 99 ;;
esac
MOCK
cat > "$fixture/bin/pnpm" <<'MOCK'
#!/usr/bin/env bash
[[ "$*" == --version ]] || exit 99
echo '11.20.0'
MOCK
cat > "$fixture/bin/fc-match" <<'MOCK'
#!/usr/bin/env bash
case "$3" in
  Inter:lang=zh-cn) printf '%s' "${TEST_ZH_FAMILY:-Noto Sans CJK SC}" ;;
  Inter:lang=en:charset=4e00) printf '%s' "${TEST_EN_FAMILY:-WenQuanYi Zen Hei}" ;;
  *) exit 99 ;;
esac
MOCK
# Any installation/cache command in --check is a regression.
for command in sudo apt-get fc-cache; do
  printf '#!/usr/bin/env bash\ntouch "$FIXTURE_ROOT/mutation"\nexit 99\n' > "$fixture/bin/$command"
done
chmod +x "$fixture/bin/"*
export PATH="$fixture/bin:$PATH"

expect_status() {
  local expected="$1" actual=0
  bash "$script" --check > "$fixture/output" 2>&1 || actual=$?
  if [[ "$actual" != "$expected" ]]; then
    cat "$fixture/output" >&2
    echo "Expected exit $expected, got $actual" >&2
    exit 1
  fi
  test ! -e "$fixture/mutation"
}

expect_status 0
export TEST_EN_FAMILY='文泉驿正黑'
expect_status 0
unset TEST_EN_FAMILY
rmdir "$fixture/node_modules"
expect_status 1
mkdir "$fixture/node_modules"
export TEST_ZH_FAMILY='Wrong font'
expect_status 1
unset TEST_ZH_FAMILY
export TEST_EN_FAMILY='Wrong font'
expect_status 1
echo 'PASS: --check accepts complete state, rejects missing dependencies and either wrong fallback, and installs nothing'
