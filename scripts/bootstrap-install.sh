#!/bin/bash
# Keep all executable work behind the final call for streamed downloads.
install_ein() (
  set -euo pipefail
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64|Darwin-x86_64|Linux-x86_64|Linux-aarch64|Linux-arm64) ;;
    *) echo 'Ein 설치는 Apple Silicon·Intel Mac과 x86_64·arm64 Linux를 지원합니다.' >&2; exit 1 ;;
  esac

  umask 077
  scratch=$(mktemp -d "${TMPDIR:-/tmp}/ein-bootstrap.XXXXXXXX")
  trap 'rm -rf "$scratch"' EXIT
  trap 'exit 1' HUP INT TERM
  cat > "$scratch/public.pem" <<'EIN_RELEASE_PUBLIC_KEY'
-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAELIWY8cVEaA9c0yeySpgbhWClVVUY
SM+8ihDkt90eokojo+cUb0w14fuoaWTLr5b9rKHxE+ldxvIvhUKrajUEZQ==
-----END PUBLIC KEY-----
EIN_RELEASE_PUBLIC_KEY

  base=https://github.com/wintermocha/Ein/releases/latest/download
  for asset in install-release.sh install-release.sh.sig; do
    if ! curl --disable --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
      --output "$scratch/$asset" "$base/$asset"; then
      echo "Ein 릴리스 자산을 내려받지 못했습니다: $asset" >&2
      exit 1
    fi
  done
  if ! /usr/bin/openssl dgst -sha256 -verify "$scratch/public.pem" \
    -signature "$scratch/install-release.sh.sig" "$scratch/install-release.sh" > /dev/null; then
    echo 'Ein 설치기의 서명을 확인할 수 없어 설치를 중단했습니다.' >&2
    exit 1
  fi
  /bin/sh "$scratch/install-release.sh" "$@"
)

install_ein "$@"
