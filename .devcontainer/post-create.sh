#!/usr/bin/env bash
set -euo pipefail

# A fresh container must be usable without extra setup: provision the same
# font stack CI uses for the visual-regression baselines and the native build
# toolchain, then install the monorepo dependencies. Swap files, .env files,
# services and MCP profiles stay manual.
cd "$(git rev-parse --show-toplevel)"

expected_pnpm=$(node -p 'require("./package.json").packageManager.split("@").pop()')
actual_pnpm=$(pnpm --version)
if [[ "$actual_pnpm" != "$expected_pnpm" ]]; then
  echo "MemoFlow requires pnpm $expected_pnpm; found $actual_pnpm" >&2
  exit 1
fi
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if (major < 22 || (major === 22 && minor < 13)) process.exit(1)'
echo "MemoFlow Codespaces tools verified: Node $(node --version), pnpm $actual_pnpm"

# Ubuntu Noble revisions pinned to the ones CI provisions for the tracked
# visual baselines. Keep this list in sync with the "Provision visual
# regression fonts" step in .github/workflows/ci.yml.
readonly FONT_PACKAGES=(
  fontconfig
  fonts-liberation
  fonts-noto-cjk=1:20230817+repack1-3
  fonts-wqy-zenhei=0.9.45-8
)

install_system_dependencies() {
  echo 'Installing visual regression fonts and native build tools ...'
  sudo env DEBIAN_FRONTEND=noninteractive apt-get update
  # python3 pulls in the standard library (including shlex), unlike python3-minimal.
  # better-sqlite3 also needs make and g++ for its node-gyp source build.
  sudo env DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends "${FONT_PACKAGES[@]}" python3 make g++
  # Align English fallback with CI despite the image's later Noto/nonlatin rules.
  # Check the first language: fontconfig may append a weak locale-derived en
  # even to zh-cn requests. Chinese requests must keep their Noto preference.
  sudo tee /etc/fonts/conf.d/60-memoflow-inter-fallback.conf > /dev/null <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <match target="pattern">
    <test name="family"><string>Inter</string></test>
    <test name="lang" qual="first" compare="contains"><string>en</string></test>
    <edit name="family" mode="prepend" binding="strong">
      <string>Arial</string>
      <string>Liberation Sans</string>
      <string>WenQuanYi Zen Hei</string>
      <string>Noto Sans CJK SC</string>
    </edit>
  </match>
</fontconfig>
EOF
  fc-cache -f
}

verify_fonts() {
  # CI preflight: Inter has no local face, so Chinese text has to fall back to
  # Noto Sans CJK SC. Any other fallback invalidates visual comparisons.
  local zh_family
  zh_family=$(fc-match -f '%{family}' 'Inter:lang=zh-cn')
  echo "Font preflight: Inter:lang=zh-cn -> $zh_family"
  if [[ "$zh_family" != 'Noto Sans CJK SC' ]]; then
    echo 'Visual baselines require the Noto Sans CJK SC fallback for Chinese text.' >&2
    exit 1
  fi
  # CJK glyphs inside English text have to fall back to WenQuanYi Zen Hei.
  local cjk_family
  cjk_family=$(fc-match -f '%{family[0]}' 'Inter:lang=en:charset=4e00')
  echo "Font preflight: Inter:lang=en:charset=4e00 -> $cjk_family"
  if [[ "$cjk_family" != 'WenQuanYi Zen Hei' && "$cjk_family" != '文泉驿正黑' ]]; then
    echo 'Visual baselines require the WenQuanYi Zen Hei fallback for CJK glyphs in English text.' >&2
    exit 1
  fi
}

install_dependencies() {
  echo 'Installing monorepo dependencies (pnpm install --frozen-lockfile) ...'
  # Retries and a longer fetch timeout absorb registry hiccups during the
  # one-off creation; the lockfile stays frozen either way.
  pnpm install --frozen-lockfile --fetch-retries 5 --fetch-timeout 120000
}

verify_state() {
  verify_fonts
  if [[ ! -d node_modules ]]; then
    echo 'Dependencies: node_modules is missing' >&2
    exit 1
  fi
  echo 'Dependencies: node_modules is present'
}

case "${1:-}" in
  --check)
    # Verify only: install nothing and fail when provisioning is incomplete.
    verify_state
    ;;
  ""|--install)
    install_system_dependencies
    verify_fonts
    install_dependencies
    ;;
  *)
    echo 'Usage: bash .devcontainer/post-create.sh [--check|--install]' >&2
    exit 2
    ;;
esac
