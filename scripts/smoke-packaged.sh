#!/usr/bin/env bash
# Runs the desktop smoke test of the app that `make package` left in desktop/dist, one launch per scenario group (the
# plan comes from scripts/smoke-desktop.cjs), each on a fresh private home (and, on Linux, a private X display), against
# this checkout's fixtures. Screenshots go to artifacts/screenshots.
#
# The app is a GUI program: on Windows it may not write to a pipe at all, and its exit code is not reliable. So it runs
# in the background with its output in files, and the verdict is the file named by AX_DEVIL_SMOKE_RESULT, which the
# app's smoke mode writes: PASS, or FAIL: and the reason. Everything lands in artifacts/smoke-logs, per group.
#
#   make smoke-packaged OS=linux|win|mac
set -euo pipefail
cd "$(dirname "$0")/.."
os="${1:-}"
# The Windows and macOS apps open on the desktop they run on, which only a CI runner may lend.
if [[ ($os == win || $os == mac) && ${CI:-} != true ]]; then
  echo "native desktop smoke runs only on CI runners; use Linux/Xvfb locally" >&2
  exit 1
fi
dist="$PWD/desktop/dist"
version="$(node scripts/app-version.cjs)"
logs="$PWD/artifacts/smoke-logs"
rm -rf "$logs"
mkdir -p "$logs"
export AX_DEVIL_SMOKE_ROOT="$PWD"

source scripts/smoke-group.sh
export AX_DEVIL_SMOKE_RESULT
flags=(--smoke-test --enable-logging)
read -r stop_seconds grace_seconds < <(node -e 'const b = require("./desktop/smoke-budget.cjs"); console.log(b.PACKAGE_EXIT_MS / 1000, b.PACKAGE_KILL_MS / 1000)')

case "$os" in
linux)
  # No FUSE is needed to extract and run an AppImage. isolated gives the run a private home and X display.
  exe="$dist/ax-devil-$version-linux-x86_64.AppImage"
  run=(scripts/isolated --display env APPIMAGE_EXTRACT_AND_RUN=1 "$exe" --ozone-platform=x11)
  ;;
mac)
  exe="$dist/mac-arm64/ax-devil.app/Contents/MacOS/ax-devil"
  run=("$exe")
  ;;
win)
  exe="$dist/win-unpacked/ax-devil.exe"
  run=("$exe")
  ;;
*)
  echo "usage: make smoke-packaged OS=linux|win|mac" >&2
  exit 2
  ;;
esac
if [[ $os != linux ]]; then
  profiles="$(mktemp -d)"
  trap 'rm -rf "$profiles"' EXIT
fi

echo "launching $exe"
ls -l "$exe"

# The package declares the ax-devil:// scheme, which is how the system learns to hand it links: the AppImage's and
# .deb's desktop entries on Linux, the bundle's Info.plist on macOS. A Windows zip declares nothing; the NSIS installer
# and the app itself register at install/run time.
verify_package() {
  case "$os" in
  linux)
    local extracted deb deb_files postinst
    extracted="$(mktemp -d)"
    trap 'rm -rf "$extracted"' RETURN
    (cd "$extracted" && "$exe" --appimage-extract '*.desktop' >/dev/null)
    grep -q 'x-scheme-handler/ax-devil' "$extracted"/squashfs-root/*.desktop
    deb="$dist/ax-devil-$version-linux-amd64.deb"
    test -f "$deb"
    test "$(dpkg-deb -f "$deb" Package)" = ax-devil
    deb_files="$(dpkg-deb -c "$deb")"
    grep -q 'opt/ax-devil/ax-devil$' <<<"$deb_files"
    grep -q 'opt/ax-devil/resources/icon.png$' <<<"$deb_files"
    grep -q 'usr/share/icons/hicolor/512x512/apps/ax-devil\.png$' <<<"$deb_files"
    postinst="$(dpkg-deb -I "$deb" postinst)"
    grep -q "'/usr/bin/ax-devil'" <<<"$postinst"
    dpkg-deb -x "$deb" "$extracted/deb"
    grep -q 'x-scheme-handler/ax-devil' "$extracted"/deb/usr/share/applications/*.desktop
    grep -q '^Icon=ax-devil$' "$extracted"/deb/usr/share/applications/*.desktop
    ;;
  mac)
    test -s "$dist/ax-devil-$version-mac-arm64.dmg"
    grep -A3 CFBundleURLSchemes "$dist/mac-arm64/ax-devil.app/Contents/Info.plist" | grep -q '<string>ax-devil</string>'
    grep -A1 CFBundleIconFile "$dist/mac-arm64/ax-devil.app/Contents/Info.plist" | grep -q '<string>icon.icns</string>'
    ;;
  win)
    test -s "$dist/ax-devil-$version-win-x64.exe"
    test -s "$dist/ax-devil-$version-win-x64.zip"
    ;;
  esac
}
verify_package

# Terminal-only CLI commands must run through the packaged executable without opening a GUI window or needing a display.
# Windows GUI subsystem executables do not attach to stdout pipes reliably; POSIX verifies directly.
if [[ $os == linux ]]; then
  unset AX_DEVIL_TEST_OPENH264
  cli_run=(scripts/isolated env -u DISPLAY -u WAYLAND_DISPLAY APPIMAGE_EXTRACT_AND_RUN=1 "$exe")
elif [[ $os == mac ]]; then
  fresh_home
  cli_run=("$exe")
fi
if [[ $os != win ]]; then
  cli_out="$("${cli_run[@]}" --version 2>&1)"
  echo "cli --version: $cli_out"
  grep -Fxq "ax-devil $version" <<<"$cli_out"
  handlers_out="$("${cli_run[@]}" list-handlers 2>&1)"
  grep -qi 'mot' <<<"$handlers_out"
fi
if [[ $os == linux ]]; then
  codec_home="$(mktemp -d)"
  trap 'rm -rf "$codec_home"' EXIT
  codec_cli=(scripts/isolated env XDG_DATA_HOME="$codec_home" APPIMAGE_EXTRACT_AND_RUN=1 "$exe" openh264)
  "${codec_cli[@]}" status | grep -q '^Disabled$'
  "${codec_cli[@]}" enable
  "${codec_cli[@]}" status | grep -q '^Enabled$'
  modules=("$codec_home"/ax-devil/codecs/*.so)
  export AX_DEVIL_TEST_OPENH264="${modules[0]}"
fi

# Every group runs, each on a fresh launch, even after one fails; the launcher owns the groups.
failed=0
summary=()
# The plan is one row per launch: group, scenarios and the launcher's own deadline in seconds for it; the launcher owns the names.
# Every row is checked before anything launches, so a stray line in the plan fails the smoke instead of becoming a launch.
plan="$(node scripts/smoke-desktop.cjs --plan '')" || { echo "FAIL: could not plan the smoke groups" >&2; exit 1; }
plan="${plan//$'\r'/}" # node prints CRLF on Windows
[[ -n $plan ]] || { echo "FAIL: no smoke groups" >&2; exit 1; }
rows=()
while IFS= read -r row; do
  [[ $row =~ ^[^[:space:]]+[[:space:]][^[:space:]]+[[:space:]][0-9]+$ ]] || { echo "FAIL: malformed smoke plan row: $row" >&2; exit 1; }
  rows+=("$row")
done <<<"$plan"
for row in "${rows[@]}"; do
  read -r group names deadline <<<"$row"
  echo "=== $group: $names (deadline ${deadline}s)"
  if run_group "$group" "$names" "$deadline"; then
    summary+=("PASS $group")
  else
    summary+=("FAIL $group")
    failed=1
  fi
done
printf '%s\n' "${summary[@]}"
exit "$failed"
