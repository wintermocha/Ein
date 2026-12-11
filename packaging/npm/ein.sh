#!/bin/sh
set -eu
bin=${EIN_HOME:-$HOME/.ein}/bin/ein
if [ ! -x "$bin" ]; then
  echo 'Ein이 설치되지 않았습니다. bun add -g --trust @wintermocha/ein으로 다시 설치하세요.' >&2
  exit 1
fi
exec "$bin" "$@"
