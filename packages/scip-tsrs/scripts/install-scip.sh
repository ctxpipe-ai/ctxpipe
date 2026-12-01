#!/usr/bin/env bash
# Installs the pinned scip command-line tool of ../scip-cli.txt into a
# directory. The snapshot tests run `scip lint` from PATH.
# Usage: install-scip.sh <directory>
set -euo pipefail
directory=${1:?usage: install-scip.sh <directory>}
os=$(uname -s | tr '[:upper:]' '[:lower:]')
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=amd64 ;;
  *) echo "no pinned scip for $(uname -m)" >&2; exit 2 ;;
esac
pins="$(dirname "$0")/../scip-cli.txt"
line=$(grep -v '^#' "$pins" | awk -v p="$os-$arch" '$1 == p') || {
  echo "no pinned scip for $os-$arch in $pins" >&2
  exit 2
}
sha=$(echo "$line" | awk '{print $2}')
url=$(echo "$line" | awk '{print $3}')
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 --connect-timeout 10 --max-time 120 -o "$work/scip.tar.gz" "$url"
# macOS has shasum. Debian slim images have only sha256sum.
if command -v sha256sum >/dev/null; then sum=(sha256sum); else sum=(shasum -a 256); fi
echo "$sha  $work/scip.tar.gz" | "${sum[@]}" -c - >/dev/null || {
  echo "checksum mismatch for $url (expected $sha)" >&2
  exit 1
}
tar -xzf "$work/scip.tar.gz" -C "$work" scip
mkdir -p "$directory"
install -m 0755 "$work/scip" "$directory/scip"
"$directory/scip" --version
