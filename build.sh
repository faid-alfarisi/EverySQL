#!/usr/bin/env bash
# Builds EverySQL for Linux or macOS and copies the results to release/
#
#   ./build.sh            app + packages (Linux: AppImage, .deb, .rpm; macOS: .app, .dmg)
#   ./build.sh portable   the bare executable only (faster)
#
# Needs Node.js 18+ and Rust (https://rustup.rs).
# Linux also needs the WebKitGTK build packages, e.g. on Debian/Ubuntu:
#   sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file \
#     libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
# macOS needs the Xcode command line tools: xcode-select --install
set -euo pipefail
cd "$(dirname "$0")"

[ -d "$HOME/.cargo/bin" ] && export PATH="$HOME/.cargo/bin:$PATH"
command -v node >/dev/null || { echo "[!] Node.js not found. Install it from https://nodejs.org"; exit 1; }
command -v cargo >/dev/null || { echo "[!] Rust not found. Install it from https://rustup.rs"; exit 1; }

if [ ! -d node_modules ]; then
  echo "=== Installing npm packages ==="
  npm ci
fi

bundle=()
[ "${1:-}" = "portable" ] && bundle=(--no-bundle)

echo "=== Building EverySQL (release) ==="
npx tauri build "${bundle[@]}"

out=release
rm -rf "$out"
mkdir -p "$out"
t=src-tauri/target/release

cp "$t/everysql" "$out/everysql"
case "$(uname -s)" in
  Darwin)
    [ -d "$t/bundle/macos" ] && cp -R "$t"/bundle/macos/*.app "$out/" 2>/dev/null || true
    [ -d "$t/bundle/dmg" ] && cp "$t"/bundle/dmg/*.dmg "$out/" 2>/dev/null || true
    ;;
  *)
    for kind in appimage deb rpm; do
      [ -d "$t/bundle/$kind" ] && find "$t/bundle/$kind" -maxdepth 1 -type f \( -name '*.AppImage' -o -name '*.deb' -o -name '*.rpm' \) -exec cp {} "$out/" \;
    done
    ;;
esac

echo
echo "=== Done. Files in $out/ ==="
ls -1 "$out"
