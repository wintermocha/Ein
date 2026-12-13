#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
root=$(pwd)
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) platform=darwin-arm64 goos=darwin goarch=arm64 ;;
  Darwin-x86_64) platform=darwin-amd64 goos=darwin goarch=amd64 ;;
  Linux-aarch64|Linux-arm64) platform=linux-arm64 goos=linux goarch=arm64 ;;
  Linux-x86_64) platform=linux-x64 goos=linux goarch=amd64 ;;
  *) echo 'Build the distribution on macOS (Apple Silicon or Intel) or Linux (x86_64 or arm64).' >&2; exit 1 ;;
esac
# Word-split on purpose so find -exec can run it.
case "$goos" in darwin) sha256='shasum -a 256' ;; *) sha256=sha256sum ;; esac

name="ein-$platform"
mkdir -p dist
stage=$(mktemp -d "$root/dist/.package.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/$name"
mkdir -p "$bundle/bin" "$bundle/licenses"

bun install --frozen-lockfile
bun build --compile --define EIN_STANDALONE=true --compile-exec-argv=--use-system-ca src/cli.ts --outfile="$bundle/bin/ein"
(
  cd sniffer
  CGO_ENABLED=0 GOOS=$goos GOARCH=$goarch go build \
    -mod=vendor -buildvcs=false -trimpath -ldflags='-s -w' -o "$bundle/bin/sniffer" ./cmd/sniffer
)
cp -R sniffer/adapters "$bundle/"
cp scripts/install.sh "$bundle/"
cp README.md "$bundle/"
mkdir "$bundle/desktop"
cp desktop/README.md desktop/VALIDATION.md "$bundle/desktop/"
mkdir -p "$bundle/sniffer" "$bundle/.agents/skills" "$bundle/docs/assets" "$bundle/docs/task-verification" "$bundle/examples"
cp docs/*.md docs/*.html "$bundle/docs/"
cp docs/task-verification/README.md "$bundle/docs/task-verification/"
cp docs/assets/*.png "$bundle/docs/assets/"
cp examples/config.json examples/events.jsonl examples/slack-manifest.json "$bundle/examples/"
voice="$bundle/share/herdr-voice"
mkdir -p "$voice"
for asset in README.md VALIDATION.md config.example.json config.agy.example.json config.codex.example.json \
    config.gemini.example.json config.openai.example.json; do
  cp "examples/herdr-voice/$asset" "$voice/"
done
sed 's|^command = \["bun", "[^"]*", "record", "--config", "voice\.local\.json", "--plugin-target"\]$|command = ["ein", "cue", "record", "--plugin-target"]|' \
  examples/herdr-voice/herdr-plugin.toml > "$voice/herdr-plugin.toml"
mkdir -p "$bundle/sniffer/scripts"
cp -R sniffer/docs sniffer/examples "$bundle/sniffer/"
cp sniffer/README.md sniffer/PROVENANCE.md "$bundle/sniffer/"
cp sniffer/scripts/demo.sh "$bundle/sniffer/scripts/"
cp -R .agents/skills/ein-setup .agents/skills/ein-install .agents/skills/codemode "$bundle/.agents/skills/"
bun scripts/bundle-links.ts rewrite "$bundle" "$(git rev-parse HEAD)"
cp sniffer/LICENSE sniffer/THIRD-PARTY-NOTICES.txt "$bundle/licenses/"
find sniffer/vendor node_modules -type f \( -iname 'license' -o -iname 'license.*' -o -name NOTICE -o -name PATENTS \) \
  -exec sh -ec 'dest=$1; shift; for f do mkdir -p "$dest/$(dirname "$f")"; cp "$f" "$dest/$f"; done' sh "$bundle/licenses" {} +
printf '%s\n' "$platform" > "$bundle/platform"
printf '%s\n' "${EIN_RELEASE_TAG:-source}" > "$bundle/release-tag"
(
  cd "$bundle"
  find . -type f ! -name SHA256SUMS -exec $sha256 {} + > SHA256SUMS
)
COPYFILE_DISABLE=1 tar -czf "$stage/$name.tar.gz" -C "$stage" "$name"
mv -f "$stage/$name.tar.gz" "dist/$name.tar.gz"
printf 'Created %s/dist/%s.tar.gz\n' "$root" "$name"
