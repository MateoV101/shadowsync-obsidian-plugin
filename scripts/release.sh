#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
VERSION=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' manifest.json)
OUT=${1:-dist/$VERSION}
MIN_SERVER=$(sed -n 's/.*"min_server": *"\([^"]*\)".*/\1/p' compat.json)
MIN_SS=$(sed -n 's/.*"min_ss": *"\([^"]*\)".*/\1/p' compat.json)
[ -n "$MIN_SERVER" ] && [ -n "$MIN_SS" ] || { echo "compat.json needs min_server and min_ss" >&2; exit 1; }

if command -v sha256sum >/dev/null 2>&1; then
	sha256() { sha256sum "$1" | cut -d' ' -f1; }
else
	sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }
fi

rm -rf "$OUT"
mkdir -p "$OUT"
cp manifest.json main.js styles.css "$OUT/"
zip -q -X -j "$OUT/shadowsync-plugin_$VERSION.zip" manifest.json main.js styles.css
(cd "$OUT" && for f in shadowsync-plugin_*.zip manifest.json main.js styles.css; do printf '%s  %s\n' "$(sha256 "$f")" "$f"; done) > "$OUT/checksums.txt.tmp"
mv "$OUT/checksums.txt.tmp" "$OUT/checksums.txt"
printf '{"component":"plugin","version":"%s","min_server":"%s","min_ss":"%s"}\n' "$VERSION" "$MIN_SERVER" "$MIN_SS" > "$OUT/release.json"
echo "built plugin $VERSION into $OUT"
