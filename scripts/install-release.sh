#!/bin/sh
set -eu

install_release() {
  tag='@RELEASE_TAG@'
  usage='Usage: sh install-release.sh [--with-hooks] [--with-cue | --without-cue]'
  if [ "$#" = 1 ] && [ "$1" = --help ]; then echo "$usage"; return; fi
  if [ "${1:-}" = --update ]; then
    if [ -z "${EIN_UPDATE_FROM:-}" ] || [ "${EIN_UPDATE_TO:-}" != "$tag" ]; then
      echo 'The installer does not match the requested Ein update.' >&2
      exit 1
    fi
    shift
  fi
  cue_option=
  for option do
    case "$option" in
      --with-hooks) ;;
      --with-cue|--with-voice|--without-cue|--without-voice)
        if [ -n "$cue_option" ]; then echo 'Choose one Ein Cue installation option.' >&2; exit 1; fi
        cue_option=$option ;;
      *) echo "$usage" >&2; exit 1 ;;
    esac
  done

  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) platform=darwin-arm64; checksum='@SHA256_ARM64@' ;;
    Darwin-x86_64) platform=darwin-amd64; checksum='@SHA256_AMD64@' ;;
    Linux-aarch64|Linux-arm64) platform=linux-arm64; checksum='@SHA256_LINUX_ARM64@' ;;
    Linux-x86_64) platform=linux-x64; checksum='@SHA256_LINUX_X64@' ;;
    *) echo 'Ein releases support Apple Silicon and Intel Macs and x86_64 or arm64 Linux.' >&2; exit 1 ;;
  esac
  case "$platform" in
    darwin-*) verify='shasum -a 256 -c -' ;;
    *) verify='sha256sum -c -' ;;
  esac
  case "$checksum" in
    ''|*[!0-9a-f]*) echo 'Download install-release.sh from a published Ein release.' >&2; exit 1 ;;
  esac

  umask 077
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/ein-release.XXXXXXXX")
  trap 'rm -rf "$scratch"' EXIT
  trap 'exit 1' HUP INT TERM
  bundle="ein-$platform"
  archive="$bundle.tar.gz"
  url="https://github.com/wintermocha/Ein/releases/download/$tag/$archive"
  (
    cd "$scratch"
    curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --retry 3 --output "$archive" "$url"
    printf '%s  %s\n' "$checksum" "$archive" | $verify
    tar -xzf "$archive"
    sh "$bundle/install.sh" "$@" </dev/null
  )
}

install_release "$@"
