#!/usr/bin/env bash
set -euo pipefail
tag="${1:?expected a version tag}"
dir="${2:?expected the release directory}"
scripts/check-release-version.sh "$tag"

printf '\n## Downloads\n\n| Platform | Package |\n| --- | --- |\n'
package() {
  local file="ax-devil-${tag#v}-$2"
  if [[ ! -s "$dir/$file" ]]; then
    echo "Missing or empty release package: $file" >&2
    exit 1
  fi
  printf '| %s | [%s](https://github.com/RasmusRynell/ax-devil/releases/download/%s/%s) |\n' "$1" "$file" "$tag" "$file"
}
package "Debian / Ubuntu" linux-amd64.deb
package "Linux portable" linux-x86_64.AppImage
package "Windows installer" win-x64.exe
package "Windows portable" win-x64.zip
package "macOS (Apple Silicon)" mac-arm64.dmg
printf '\n[Installation instructions](https://github.com/RasmusRynell/ax-devil/blob/%s/README.md#install)\n' "$tag"
