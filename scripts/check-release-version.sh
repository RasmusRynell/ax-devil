#!/usr/bin/env bash
# Print the changelog entry for the tagged application version.
#
#   make verify-release-version TAG=v1.2.3
set -euo pipefail
cd "$(dirname "$0")/.."

tag="${1:?usage: make verify-release-version TAG=v1.2.3}"
version="$(node scripts/app-version.cjs)"
if [[ $tag != "v$version" ]]; then
  echo "Version mismatch: tag $tag, expected v$version from Cargo.toml" >&2
  exit 1
fi
awk -v heading="[$version]" '
  /^## / { active = ($2 == heading); if (active) count++; next }
  active { print; if (NF) content = 1 }
  END {
    if (count != 1 || !content) {
      print "Expected one nonempty " heading " entry in CHANGELOG.md" > "/dev/stderr"
      exit 1
    }
  }
' CHANGELOG.md
