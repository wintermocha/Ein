#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/ein-admin-install-test.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
export HOME="$tmp/home" EIN_HOME="$tmp/ein" TMPDIR="$tmp/tmp"
export BUN_INSTALL="$tmp/bun" BUN_INSTALL_CACHE_DIR="$tmp/bun-cache"
export XDG_CONFIG_HOME="$tmp/config" FIXTURES="$tmp/fixtures"
mkdir -p "$HOME" "$TMPDIR" "$FIXTURES" "$tmp/dist" "$tmp/source/scripts" "$tmp/source/src" "$tmp/source/packaging"
cp -R "$root/packaging/npm" "$tmp/source/packaging/"
cp "$root/scripts/package-bun-installer.sh" "$tmp/source/scripts/"
export PATH="$tmp:$PATH"
cat > "$tmp/curl" <<'EOF'
#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
  case "$1" in --output) shift; output=$1 ;; https://*) url=$1 ;; esac
  shift
done
case "$url" in
  https://github.com/wintermocha/Ein/releases/latest/download/install-release.sh|\
  https://github.com/wintermocha/Ein/releases/latest/download/install-release.sh.sig)
    cp "$FIXTURES/${url##*/}" "$output" ;;
  *) exit 7 ;;
esac
EOF
chmod 755 "$tmp/curl"
/usr/bin/openssl ecparam -name prime256v1 -genkey -noout -out "$tmp/key.pem"
/usr/bin/openssl ec -in "$tmp/key.pem" -pubout -out "$tmp/source/src/release-public-key.txt" 2>/dev/null
awk -v key="$tmp/source/src/release-public-key.txt" '
  /^-----BEGIN PUBLIC KEY-----$/ {while ((getline line < key) > 0) print line; close(key); skipping=1; next}
  /^-----END PUBLIC KEY-----$/ {skipping=0; next}
  !skipping {print}
' "$root/scripts/bootstrap-install.sh" > "$tmp/source/scripts/bootstrap-install.sh"
cat > "$FIXTURES/install-release.sh" <<'EOF'
#!/bin/sh
set -eu
mkdir -p "$EIN_HOME/bin"
printf '%s\n' "$@" > "$EIN_HOME/args"
cat > "$EIN_HOME/bin/ein" <<'BIN'
#!/bin/sh
printf '%s\n' "$@"
BIN
chmod +x "$EIN_HOME/bin/ein"
EOF
/usr/bin/openssl dgst -sha256 -sign "$tmp/key.pem" -out "$FIXTURES/install-release.sh.sig" "$FIXTURES/install-release.sh"

# An incomplete or invalid download must never run even a benign installer.
sed '$d' "$tmp/source/scripts/bootstrap-install.sh" | /bin/bash
test ! -e "$EIN_HOME"
mv "$FIXTURES/install-release.sh.sig" "$FIXTURES/saved.sig"
if /bin/bash "$tmp/source/scripts/bootstrap-install.sh"; then exit 1; fi
test ! -e "$EIN_HOME"
printf 'invalid signature\n' > "$FIXTURES/install-release.sh.sig"
if /bin/bash "$tmp/source/scripts/bootstrap-install.sh"; then exit 1; fi
test ! -e "$EIN_HOME"
mv "$FIXTURES/saved.sig" "$FIXTURES/install-release.sh.sig"
cat "$tmp/source/scripts/bootstrap-install.sh" | /bin/bash -s -- --with-hooks
test "$(cat "$EIN_HOME/args")" = --with-hooks
rm "$EIN_HOME/args"

# Install the actual tarball with Bun, not a hand-wired shim.
sh "$root/scripts/package-bun-installer.sh" "$tmp/dist"
rm "$tmp/dist"/*.tgz
sh "$tmp/source/scripts/package-bun-installer.sh" "$tmp/dist"
bun add -g --trust "$tmp/dist/"*.tgz
test -f "$EIN_HOME/args"
test "$("$BUN_INSTALL/bin/ein" 'two words')" = 'two words'
echo 'Ein bootstrap and Bun global installation verified.'
