#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
  echo '사용법: sh scripts/package-bun-installer.sh <출력 폴더>' >&2
  exit 2
fi
out=$(CDPATH= cd -- "$1" && pwd)
umask 077
stage=$(mktemp -d "${TMPDIR:-/tmp}/ein-bun-package.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
awk '/^-----BEGIN PUBLIC KEY-----$/{inside=1} inside{print} /^-----END PUBLIC KEY-----$/{exit}' \
  "$root/scripts/bootstrap-install.sh" > "$stage/public.pem"
cmp "$root/src/release-public-key.txt" "$stage/public.pem"
cp "$root/packaging/npm/package.json" "$root/packaging/npm/ein.sh" "$root/packaging/npm/README.md" \
  "$root/scripts/bootstrap-install.sh" "$stage/"
chmod 755 "$stage/ein.sh"
(cd "$stage" && npm pack --ignore-scripts --pack-destination "$out")
