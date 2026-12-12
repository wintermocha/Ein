#!/bin/sh
set -eu
umask 077
with_hooks=false
cue_action=setup
usage='Usage: sh install.sh [--with-hooks] [--with-cue | --without-cue] (set EIN_HOME to choose an installation directory).'
if [ "$#" = 1 ] && [ "$1" = --help ]; then echo "$usage"; exit 0; fi
for option do
  case "$option" in
    --with-hooks) with_hooks=true ;;
    --with-cue|--with-voice|--without-cue|--without-voice)
      if [ "$cue_action" != setup ]; then echo 'Choose one Ein Cue installation option.' >&2; exit 1; fi
      case "$option" in --with-*) cue_action=enable ;; *) cue_action=disable ;; esac
      ;;
    *) echo "$usage" >&2; exit 1 ;;
  esac
done

cd "$(dirname "$0")"
bundle=$(pwd)
target=${EIN_HOME:-"$HOME/.ein"}
case "$target" in /|'') echo 'Choose a user installation directory.' >&2; exit 1 ;; /*) ;; *) echo 'EIN_HOME must be absolute.' >&2; exit 1 ;; esac
if [ ! -f SHA256SUMS ]; then
  echo 'Run install.sh from an extracted Ein release. To build one from source, run bun run package.' >&2
  exit 1
fi
case "$(uname -s)" in
  Darwin) shasum -a 256 -c SHA256SUMS >/dev/null ;;
  *) sha256sum -c SHA256SUMS >/dev/null ;;
esac
if [ "${EIN_UPDATE_TO+x}" = x ] && ! printf '%s\n' "$EIN_UPDATE_TO" | cmp -s - "$bundle/release-tag"; then
  echo 'The package release tag does not match the requested update.' >&2
  exit 1
fi
case "$(uname -s)-$(uname -m)-$(cat platform)" in
  Darwin-arm64-darwin-arm64|Darwin-x86_64-darwin-amd64) os=darwin ;;
  Linux-aarch64-linux-arm64|Linux-arm64-linux-arm64|Linux-x86_64-linux-x64) os=linux ;;
  *) echo "This release targets $(cat platform). Choose a release for this computer's OS and CPU." >&2; exit 1 ;;
esac
if [ "$os" = linux ] && ! command -v flock >/dev/null 2>&1; then
  echo 'Install flock (util-linux) to run the Ein installer on Linux.' >&2
  exit 1
fi

mkdir -p "$target/bin" "$target/adapters" "$target/skills" "$target/share"
lock="$target/.install.lock"
acquire_lock() {
  if [ "$os" = darwin ]; then
    shlock -p "$$" -f "$lock"
    return
  fi
  # The lock file is removed on exit, so also require that the locked file is still the current one.
  exec 9>>"$lock" && flock -n 9 && [ "$lock" -ef "/proc/$$/fd/9" ]
}
if ! acquire_lock; then
  echo 'Another Ein installation is running.' >&2
  exit 1
fi
trap 'rm -f "$target/.install.lock"' EXIT
if [ "${EIN_UPDATE_FROM+x}" = x ]; then
  installed=unversioned
  if [ -f "$target/release-tag" ]; then
    installed=$(cat "$target/release-tag")
  elif [ -e "$target/release-tag" ] || [ -L "$target/release-tag" ]; then
    echo 'Cannot read the installed release tag.' >&2
    exit 1
  fi
  if [ "$installed" != "$EIN_UPDATE_FROM" ]; then
    echo 'The installed release changed. Run ein update again.' >&2
    exit 1
  fi
fi
stage=$(mktemp -d "$target/.install.XXXXXXXX")
backup="$target/backups/${stage##*.}"
new_backup=false
if [ ! -e "$backup" ] && [ ! -L "$backup" ]; then new_backup=true; fi
pending=
restore_on_error() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ "$status" -ne 0 ]; then
    for rel in $pending; do
      if [ ! -e "$stage/$rel" ]; then mv "$target/$rel" "$stage/$rel"; fi
      if [ -e "$backup/$rel" ] || [ -L "$backup/$rel" ]; then
        mv "$backup/$rel" "$target/$rel"
      fi
    done
  fi
  rm -rf "$stage"
  rm -f "$target/.install.lock"
  exit "$status"
}
trap restore_on_error EXIT
trap 'exit 1' HUP INT TERM
cp -R "$bundle/bin" "$bundle/adapters" "$bundle/release-tag" "$bundle/share" "$stage/"
mkdir "$stage/skills"
cp -R "$bundle/.agents/skills/codemode" "$bundle/.agents/skills/ein-install" "$bundle/.agents/skills/ein-setup" "$stage/skills/"
EIN_HOME="$target" "$stage/bin/sniffer" memory init
for rel in bin/ein bin/sniffer adapters/claude-mod adapters/codex adapters/antigravity skills/codemode skills/ein-install skills/ein-setup share/herdr-voice release-tag; do
  current="$target/$rel"
  if [ -e "$current" ] && [ ! -L "$current" ] && { [ "$rel" = release-tag ] || [ -x "$current" ]; } &&
      diff -qr "$stage/$rel" "$current" >/dev/null; then
    continue
  fi
  pending="$rel $pending"
  if [ -e "$current" ] || [ -L "$current" ]; then
    mkdir -p "$backup/$(dirname "$rel")"
    mv "$current" "$backup/$rel"
  fi
  mv "$stage/$rel" "$current"
done
if [ -d "$backup" ]; then printf 'Previous files saved in %s\n' "$backup"; fi
printf 'Installed ein and sniffer in %s/bin\n' "$target"
printf 'Add %s/bin to your shell PATH to run ein and sniffer.\n' "$target"
printf '기존 도구의 기억을 가져오려면 "%s/bin/ein" setup --memory 를 실행하세요.\n' "$target"
pending=
skill_failed=false
# Link an installed skill into an agent's skills directory, keeping any same-name entry the user owns.
link_skill() {
  if [ "$1/$2" -ef "$target/skills/$2" ] || ln -s "$target/skills/$2" "$1/" 2>/dev/null; then return 0; fi
  if [ -e "$1/$2" ] || [ -L "$1/$2" ]; then
    printf '기존 %s/%s 스킬을 유지했습니다. Ein 스킬은 %s/skills/%s 에 있습니다.\n' "$1" "$2" "$target" "$2" >&2
  else
    printf 'Ein 설치는 완료했으나 %s/%s 에 스킬을 등록하지 못했습니다. 디렉터리 권한을 확인하고 설치를 다시 실행하세요.\n' "$1" "$2" >&2
    skill_failed=true
  fi
  return 1
}
skill_dir="$HOME/.agents/skills"
mkdir -p "$skill_dir"
if link_skill "$skill_dir" codemode; then
  printf '새 Codex 세션에서 $codemode 스킬을 사용할 수 있습니다. 등록 경로는 %s/codemode 입니다.\n' "$skill_dir"
  if command -v codex >/dev/null 2>&1 && features=$(codex features list 2>/dev/null) &&
    printf '%s\n' "$features" | awk '$1 == "code_mode" && $2 != "removed" && $NF == "false" { off = 1 } END { exit !off }'; then
    echo 'Codex CLI의 Code Mode가 꺼져 있습니다. 사용하려면 codex features enable code_mode 를 실행하고 새 Codex 세션을 여세요.'
  fi
fi
registered=
for name in ein-install ein-setup; do
  if link_skill "$skill_dir" "$name"; then registered="$registered \$$name"; fi
done
if [ -n "$registered" ]; then
  printf '새 Codex 세션에서%s 스킬을 사용할 수 있습니다. 등록 경로는 %s 입니다.\n' "$registered" "$skill_dir"
fi
claude_skill_dir="$HOME/.claude/skills"
if [ -d "$HOME/.claude" ] || command -v claude >/dev/null 2>&1; then
  mkdir -p "$claude_skill_dir"
  registered=
  for name in ein-install ein-setup; do
    if link_skill "$claude_skill_dir" "$name"; then registered="$registered /$name"; fi
  done
  if [ -n "$registered" ]; then
    printf '새 Claude Code 세션에서%s 스킬을 사용할 수 있습니다. 등록 경로는 %s 입니다.\n' "$registered" "$claude_skill_dir"
  fi
else
  printf 'Claude Code가 없어 %s 에는 등록하지 않았습니다. Claude Code를 설치한 뒤 mkdir -p "%s" && ln -s "%s/skills/ein-install" "%s/skills/ein-setup" "%s/" 를 실행하세요.\n' \
    "$claude_skill_dir" "$claude_skill_dir" "$target" "$target" "$claude_skill_dir"
fi
echo '에이전트를 열고 Claude Code에서는 /ein-setup, Codex에서는 $ein-setup 을 입력하면 Slack 연결을 안내합니다. 설치 점검은 /ein-install 또는 $ein-install 입니다.'
if [ "$skill_failed" = true ]; then exit 1; fi
if [ "$with_hooks" = true ]; then
  if ! EIN_HOME="$target" "$target/bin/sniffer" install-hooks; then
    echo 'Ein is installed. Resolve the profile error above and rerun install.sh --with-hooks.' >&2
    exit 1
  fi
fi
if ! EIN_HOME="$target" "$target/bin/ein" cue "$cue_action" </dev/null; then
  printf 'Ein 설치를 완료했습니다. Ein Cue 설정을 다시 시도하려면 EIN_HOME="%s" "%s/bin/ein" cue %s 를 실행하세요.\n' "$target" "$target" "$cue_action" >&2
fi

# Only backups marked by a successful install are safe to prune.
if [ "$new_backup" = true ] && [ ! -L "$target/backups" ] && [ -d "$target/backups" ] && (
  cd -P "$target/backups" || exit 1
  latest="./${backup##*/}"
  marker=.ein-install-backup
  [ ! -L "$latest" ] && [ -d "$latest" ] || exit 1
  (set -C; : > "$latest/$marker") || exit 1
  pruned=true
  for older in ./*; do
    [ "$older" != "$latest" ] && [ ! -L "$older" ] && [ -d "$older" ] &&
      [ ! -L "$older/$marker" ] && [ -f "$older/$marker" ] || continue
    rm -rf "$older" || pruned=false
  done
  "$pruned"
); then
  printf '설치 프로그램이 관리하는 백업 중 최신 백업만 보관합니다.\n'
fi
