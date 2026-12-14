#!/bin/sh
# Run after bun run package on the same host.
set -eu
cd "$(dirname "$0")/.."
root=$(pwd)
bun_bin=$(command -v bun)
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) archive=ein-darwin-arm64 sha256='shasum -a 256' ;;
  Darwin-x86_64) archive=ein-darwin-amd64 sha256='shasum -a 256' ;;
  Linux-aarch64|Linux-arm64) archive=ein-linux-arm64 sha256=sha256sum ;;
  Linux-x86_64) archive=ein-linux-x64 sha256=sha256sum ;;
  *) exit 1 ;;
esac
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export HOME="$scratch/user"
export CODEX_HOME="$scratch/codex-profile"
export CI=1
export XDG_CONFIG_HOME="$HOME/.config"
mkdir -p "$HOME" "$CODEX_HOME"
export EIN_HOME="$scratch/ein's home"
export EIN_CONFIG="$scratch/missing-config.json"
export PATH="$EIN_HOME/bin:/usr/bin:/bin:/usr/sbin:/sbin"
unset EIN_APP_TOKEN EIN_BOT_TOKEN EIN_SNIFFER_BIN HERDR_BIN_PATH HERDR_CONFIG_PATH HERDR_SOCKET_PATH HERDR_SESSION
cd "$scratch"
tar -xzf "$root/dist/$archive.tar.gz"
grep -q '  ./release-tag$' "$archive/SHA256SUMS"
printf '%s\n' "${EIN_RELEASE_TAG:-source}" | cmp - "$archive/release-tag"
for name in codemode ein-install ein-setup; do
  diff -r "$root/.agents/skills/$name" "$archive/.agents/skills/$name"
done
cmp "$root/docs/task-verification/README.md" "$archive/docs/task-verification/README.md"
test -s "$archive/desktop/VALIDATION.md"
test -s "$archive/docs/live-verification.md"
for page in README VALIDATION; do
  grep -Fq '(../docs/live-verification.md)' "$archive/desktop/$page.md"
done
grep -Fq '(share/herdr-voice/README.md)' "$archive/README.md"
grep -Fq '(../share/herdr-voice/README.md)' "$archive/docs/voice.md"
if grep -Fq 'examples/herdr-voice/README.md' "$archive/README.md" "$archive/docs/voice.md"; then exit 1; fi
"$bun_bin" "$root/scripts/bundle-links.ts" check "$archive" "$(git -C "$root" rev-parse HEAD)"
voice=share/herdr-voice
for asset in README.md VALIDATION.md config.example.json config.agy.example.json config.codex.example.json \
    config.gemini.example.json config.openai.example.json; do
  cmp "$root/examples/herdr-voice/$asset" "$archive/$voice/$asset"
done
test "$(find "$archive/$voice" -mindepth 1 | wc -l | tr -d ' ')" = 8
"$bun_bin" -e '
  const manifest = Bun.TOML.parse(await Bun.file(process.argv[1]).text());
  const expected = ["ein", "cue", "record", "--plugin-target"];
  const pane = manifest.panes.find(pane => pane.id === "dictate");
  if (manifest.id !== "ein.voice" || manifest.name !== "Ein Cue" || pane?.placement !== "popup" || pane.title !== "Ein Cue" ||
      JSON.stringify(pane.command) !== JSON.stringify(expected)) process.exit(1);
' "$archive/$voice/herdr-plugin.toml"
if EIN_UPDATE_FROM=unversioned EIN_UPDATE_TO=wrong-release sh "$archive/install.sh"; then exit 1; fi
if sh "$archive/install.sh" --with-voice --without-cue; then exit 1; fi
sh "$archive/install.sh" --help | grep -Fq -- '--with-cue | --without-cue'
test ! -e "$EIN_HOME"
# An older release can only pass --update to the bootstrap. The new bundle owns the first voice decision.
legacy_home="$scratch/legacy-install"
legacy_user="$scratch/legacy-user"
mkdir -p "$legacy_home/bin" "$legacy_user/.config/ein" no-downloads
printf '#!/bin/sh\nexit 42\n' > "$legacy_home/bin/ein"
chmod +x "$legacy_home/bin/ein"
printf '%s\n' main-1-1234567 > "$legacy_home/release-tag"
cat > no-downloads/brew <<'CLI'
#!/bin/sh
printf '%s\n' "$0" >> "$HOME/unexpected-download"
exit 1
CLI
chmod +x no-downloads/brew
cp no-downloads/brew no-downloads/curl
legacy_install() {
  HOME="$legacy_user" EIN_HOME="$legacy_home" XDG_CONFIG_HOME="$legacy_user/.config" \
    PATH="$scratch/no-downloads:$PATH" sh "$archive/install.sh" "$@" > legacy-output 2>&1 || { cat legacy-output >&2; return 1; }
}
(
  export EIN_UPDATE_FROM=main-1-1234567 EIN_UPDATE_TO="$(cat "$archive/release-tag")"
  legacy_install
)
cmp "$archive/release-tag" "$legacy_home/release-tag"
cmp "$archive/bin/ein" "$legacy_home/bin/ein"
test -f "$legacy_home/$voice/herdr-plugin.toml"
grep -Fq 'cue enable' legacy-output
test ! -e "$legacy_home/voice/activation"
test ! -e "$legacy_user/unexpected-download"
legacy_install --without-voice
printf 'disabled\n' | cmp - "$legacy_home/voice/activation"
legacy_install
printf 'disabled\n' | cmp - "$legacy_home/voice/activation"
test ! -e "$legacy_user/unexpected-download"
# Invalid personal settings must not roll back a successful base update or opt the user in.
printf 'invalid JSON\n' > "$legacy_user/.config/ein/voice.json"
legacy_install --with-cue
grep -Fq "EIN_HOME=\"$legacy_home\" \"$legacy_home/bin/ein\" cue enable" legacy-output
printf 'disabled\n' | cmp - "$legacy_home/voice/activation"
cmp "$archive/release-tag" "$legacy_home/release-tag"
cmp "$archive/bin/ein" "$legacy_home/bin/ein"
printf 'invalid JSON\n' | cmp - "$legacy_user/.config/ein/voice.json"
test ! -e "$legacy_home/.install.lock"
test ! -e "$legacy_user/unexpected-download"
mkdir -p "$HOME/.config/ein"
voice_config="$HOME/.config/ein/voice.json"
printf '%s\n' '{"stt":{"kind":"command","argv":["unused"]},"cleanup":{"kind":"none"}}' > "$voice_config"
cp "$voice_config" personal-voice.json
mkdir feature-cli
cat > feature-cli/codex <<'CLI'
#!/bin/sh
printf '%s\n' "$*" >> "$HOME/codex-calls"
test "$*" = 'features list' || exit 1
printf '%s\n' 'code_mode_only  under development  false' "$FEATURE_ROW"
CLI
chmod +x feature-cli/codex
install_with_features() {
  FEATURE_ROW="$1" PATH="$scratch/feature-cli:$PATH" sh "$archive/install.sh" > install-output
}
hint='codex features enable code_mode'
(
  export EIN_UPDATE_FROM=unversioned EIN_UPDATE_TO="$(cat "$archive/release-tag")"
  install_with_features 'code_mode  under development  false'
)
grep -Fq "$hint" install-output
skill="$HOME/.agents/skills/codemode"
test "$(readlink "$skill")" = "$EIN_HOME/skills/codemode"
diff -r "$archive/.agents/skills/codemode" "$skill/"
for name in ein-install ein-setup; do
  test "$(readlink "$HOME/.agents/skills/$name")" = "$EIN_HOME/skills/$name"
  diff -r "$archive/.agents/skills/$name" "$EIN_HOME/skills/$name"
done
# Without Claude Code the installer leaves its profile alone; once the profile exists, reinstalls register there too.
test ! -e "$HOME/.claude"
mkdir "$HOME/.claude"
cmp "$archive/release-tag" "$EIN_HOME/release-tag"
diff -r "$archive/$voice" "$EIN_HOME/$voice"
cmp personal-voice.json "$voice_config"
printf '%s\n' '설치한 Ein에서 음성 초안을 미리 봅니다.' > dictated.txt
ein cue text --text-file dictated.txt --write-draft received.txt
cmp dictated.txt received.txt
ein voice text --text-file dictated.txt --write-draft legacy-draft.txt
cmp received.txt legacy-draft.txt
if EIN_UPDATE_FROM=unversioned sh "$archive/install.sh"; then exit 1; fi
test ! -e "$EIN_HOME/.install.lock"
# A second installer must stop while another one holds the lock.
lock="$EIN_HOME/.install.lock"
case "$archive" in
  ein-darwin-*)
    printf '%s\n' "$$" > "$lock"
    if sh "$archive/install.sh" > locked-output 2>&1; then exit 1; fi ;;
  *)
    if flock "$lock" sh "$archive/install.sh" > locked-output 2>&1; then exit 1; fi ;;
esac
grep -Fq 'Another Ein installation is running.' locked-output
rm "$lock"
test -f "$EIN_HOME/memory/store/.ein-store.json"
test -f "$EIN_HOME/adapters/claude-mod/.claude-plugin/plugin.json"
test -f "$EIN_HOME/adapters/antigravity/sniffer-memory-agent.md"
test -f "$EIN_HOME/adapters/codex/hooks.example.json"
sniffer version > sniffer-version.json
ein sniffer version > ein-sniffer-version.json
cmp sniffer-version.json ein-sniffer-version.json
ein --help
# The installed binary carries its Desktop panels, even outside a source checkout.
(
  export HERDR_APP_HOME="$scratch/Herdr Desktop"
  ein desktop install
  ein desktop status | grep -Fq '일치'
  grep -Fq "$EIN_HOME/bin/ein" "$HERDR_APP_HOME/mods/ein/main.js"
  test -s "$HERDR_APP_HOME/mods/ein/operations.js"
  test -s "$HERDR_APP_HOME/mods/ein/memory.js"
  ein desktop update
  ein desktop uninstall
  test ! -e "$HERDR_APP_HOME/mods/ein"
  # Onboarding below must start with an empty project list.
  export EIN_HOME="$scratch/desktop-install"
  mkdir -m 700 "$EIN_HOME"
  ln -s "$scratch/$archive/bin" "$EIN_HOME/bin"
  sniffer memory init
  mkdir "$scratch/desktop-project"
  cd "$scratch/desktop-project"
  ein project add --id demo --path "$PWD"
  export EIN_SNIFFER_EXPECT_PROJECT=demo
  save_draft() {
    ein desktop draft prepare > draft.json
    ruby -rjson -e '
      info = JSON.parse(File.read("draft.json"))
      File.write(info.fetch("path"), JSON.generate({id: "demo-note", revision: ARGV[0], description: "첫 기록", body: ARGV[1]}))
      File.write("draft-id", info.fetch("id"))
    ' "$1" "$2"
    ein desktop draft save "$(cat draft-id)"
  }
  save_draft new '한글 본문'
  revision=$(ein memory read --id demo-note | ruby -rjson -e 'print JSON.parse(STDIN.read).fetch("revision")')
  save_draft "$revision" '수정된 본문'
  if save_draft "$revision" 'old version' 2>conflict; then exit 1; fi
  ein memory read --id demo-note | grep -Fq '수정된 본문'
)
"$bun_bin" "$root/test/fixtures/onboarding-memory.ts" "$EIN_HOME/bin/ein"
"$bun_bin" "$root/test/fixtures/bookmark-memory.ts" "$EIN_HOME/bin/ein"
"$bun_bin" "$root/test/fixtures/history-search.ts" "$EIN_HOME/bin/ein"
ein setup --manifest > manifest.json
ruby -rjson -e 'abort unless JSON.parse(File.read(ARGV[0])) == JSON.parse(File.read(ARGV[1]))' \
  manifest.json "$root/examples/slack-manifest.json"
EIN_CONFIG="$root/examples/config.json" ein check
mkdir folder-1 folder-2
sniffer project add --id folder-1 --path "$scratch/folder-1"
sniffer project add --id folder-2 --path "$scratch/folder-2"
fixture="$root/sniffer/examples/memories/projects/folder-1/m-local-port.md"
(cd folder-1 && sniffer memory save --input "$fixture" --if-revision new --request-id smoke-save)
# A Slack alias must not invalidate the merged config for every memory lookup.
(
  export EIN_CONFIG="$scratch/slack.json"
  mkdir web
  ln -s web web-link
  cd web
  ein project add --id web --path .
  printf '%s\n' '{"team":"TTEST","appId":"ATEST","botUser":"UBOT","ownerUser":"UOWNER","watchChannels":[]}' > "$EIN_CONFIG"
  cp "$EIN_CONFIG" before.json
  cp "$EIN_HOME/config.json" local-before.json
  if ein project connect --id other --runner codex --yes 2>conflict; then
    echo 'Unexpectedly saved conflicting project alias' >&2
    exit 1
  fi
  cmp before.json "$EIN_CONFIG"
  cmp local-before.json "$EIN_HOME/config.json"
  grep -Fq 'Sniffer' conflict
  (cd ../folder-1 && ein memory search --query PORT) > search.json
  grep -Fq 'm-local-port' search.json
  (cd ../web-link && ein project connect --id web --runner codex --yes)
  ein check
  ruby -rjson -e '
    path = ENV.fetch("EIN_CONFIG")
    settings = JSON.parse(File.read(path))
    abort unless File.realpath(settings.fetch("projects").fetch("web").fetch("path")) == Dir.pwd
    settings["projects"] = {"other" => {"path" => "web-link"}}
    File.write(path, JSON.generate(settings))
  '
  cp "$EIN_CONFIG" existing.json
  if ein check 2>diagnostic; then exit 1; fi
  grep -Fq 'Sniffer' diagnostic
  grep -Fq '프로젝트' diagnostic
  cmp existing.json "$EIN_CONFIG"
  cmp local-before.json "$EIN_HOME/config.json"

  # A default installation with no local registrations still validates all Slack roots.
  export HOME="$scratch/default-user"
  mkdir -p "$HOME/.ein"
  ln -s "$EIN_HOME/bin" "$HOME/.ein/bin"
  unset EIN_HOME
  ein check
  ruby -rjson -e '
    path = ENV.fetch("EIN_CONFIG")
    settings = JSON.parse(File.read(path))
    settings["projects"]["web"] = {"path" => "web"}
    File.write(path, JSON.generate(settings))
  '
  cp "$EIN_CONFIG" duplicate.json
  if ein check 2>diagnostic; then exit 1; fi
  grep -Fq 'Sniffer' diagnostic
  if (cd ../folder-2 && ein project connect --id fresh --runner codex --yes) 2>conflict; then exit 1; fi
  grep -Fq 'Sniffer' conflict
  cmp duplicate.json "$EIN_CONFIG"
  test ! -e "$HOME/.ein/config.json"
)
mkdir folder-1/indexer
(cd folder-1 && ein delegate --cwd indexer -- ein memory search --query PORT) > delegated-search.json
ruby -rjson -e '
  result = JSON.parse(File.read(ARGV.fetch(0)))
  abort unless result.fetch("project_id") == "folder-1"
  abort unless result.fetch("hits").map { |hit| hit.fetch("memory").fetch("id") } == ["m-local-port"]
' delegated-search.json
(cd folder-1 && ein delegate --project folder-2 --cwd ../folder-2 -- ein memory search --query PORT) > reassigned-search.json
ruby -rjson -e 'result = JSON.parse(File.read(ARGV.fetch(0))); abort unless result.fetch("project_id") == "folder-2" && result.fetch("hits").empty?' reassigned-search.json
if (cd folder-1 && EIN_SNIFFER_EXPECT_PROJECT=folder-1 EIN_SNIFFER_DELEGATION=assigned \
    sniffer delegate --project folder-2 --cwd ../folder-2 -- touch "$scratch/unexpected-child"); then exit 1; fi
test ! -e "$scratch/unexpected-child"
install_with_features 'code_mode  under development  true'
if grep -Fq "$hint" install-output; then exit 1; fi
install_with_features ''
if grep -Fq "$hint" install-output; then exit 1; fi
test "$(cat "$HOME/codex-calls")" = "$(printf '%s\n' 'features list' 'features list' 'features list')"
for name in ein-install ein-setup; do
  test "$(readlink "$HOME/.claude/skills/$name")" = "$EIN_HOME/skills/$name"
done
test ! -e "$EIN_HOME/backups"
codex_hooks="$CODEX_HOME/hooks.json"
agy_hooks="$HOME/.gemini/config/hooks.json"
test ! -e "$codex_hooks" && test ! -e "$agy_hooks"
mkdir -p "$HOME/.gemini/config"
printf '%s\n' '{"description":"existing Codex hooks","hooks":{}}' > "$codex_hooks"
printf '%s\n' '{"existing-host":{"hooks":{}}}' > "$agy_hooks"
sh "$archive/install.sh" --with-hooks
grep -q 'existing Codex hooks' "$codex_hooks"
grep -q 'existing-host' "$agy_hooks"
ruby -rjson -rshellwords -e '
  def commands(value)
    case value
    when Hash then value.values_at("command").compact + value.values.flat_map { |item| commands(item) }
    when Array then value.flat_map { |item| commands(item) }
    else []
    end
  end
  ARGV.each do |path|
    hooks = commands(JSON.parse(File.read(path)))
    abort "Missing hooks in #{path}" if hooks.empty?
    hooks.each do |command|
      binary = File.realpath(File.join(ENV.fetch("EIN_HOME"), "bin", "sniffer"))
      abort "Invalid hook executable" unless Shellwords.split(command).first(2) == [binary, "hook"]
    end
  end
' "$codex_hooks" "$agy_hooks"
$sha256 "$codex_hooks" "$agy_hooks" > installed-hooks.sha256
sh "$archive/install.sh" --with-hooks
$sha256 -c installed-hooks.sha256
test "$(ls "$HOME/.agents/skills" | tr '\n' ' ')" = 'codemode ein-install ein-setup '
test "$(ls "$HOME/.claude/skills" | tr '\n' ' ')" = 'ein-install ein-setup '
for name in codemode ein-install ein-setup; do
  test ! -e "$EIN_HOME/skills/$name/$name"
done
conflict_user="$scratch/conflicting-user"
conflict_codex="$scratch/conflicting-codex"
mkdir -p "$conflict_user/.gemini/config" "$conflict_codex" "$conflict_user/.agents/skills/codemode"
printf '%s\n' 'my own skill' > "$conflict_user/.agents/skills/codemode/SKILL.md"
printf '%s\n' '{"description":"local","hooks":{}}' > "$conflict_codex/hooks.json"
cp "$conflict_codex/hooks.json" codex-before.json
printf '%s\n' '{"sniffer-memory":{"custom":true}}' > "$conflict_user/.gemini/config/hooks.json"
if HOME="$conflict_user" CODEX_HOME="$conflict_codex" sh "$archive/install.sh" --with-hooks; then exit 1; fi
test "$(cat "$conflict_user/.agents/skills/codemode/SKILL.md")" = 'my own skill'
test ! -e "$conflict_user/.agents/skills/codemode/codemode"
# Same-name skills the user owns stay in place for both agents and do not fail the install.
skill_user="$scratch/skill-owner"
mkdir -p "$skill_user/.agents/skills/ein-setup" "$skill_user/.claude/skills/ein-setup"
printf '%s\n' 'my own setup' > "$skill_user/.agents/skills/ein-setup/SKILL.md"
cp "$skill_user/.agents/skills/ein-setup/SKILL.md" "$skill_user/.claude/skills/ein-setup/"
ln -s "$scratch/elsewhere" "$skill_user/.claude/skills/ein-install"
for attempt in first repeat; do
  HOME="$skill_user" sh "$archive/install.sh" > skill-owner-output 2>&1 || { echo "$attempt" >&2; cat skill-owner-output >&2; exit 1; }
done
for dir in .agents .claude; do
  test "$(cat "$skill_user/$dir/skills/ein-setup/SKILL.md")" = 'my own setup'
  test ! -e "$skill_user/$dir/skills/ein-setup/ein-setup"
done
test "$(readlink "$skill_user/.claude/skills/ein-install")" = "$scratch/elsewhere"
test "$(readlink "$skill_user/.agents/skills/ein-install")" = "$EIN_HOME/skills/ein-install"
# Claude Code found only on PATH gets the skills as well.
path_user="$scratch/claude-on-path"
mkdir -p "$path_user" claude-cli
printf '#!/bin/sh\nexit 1\n' > claude-cli/claude
chmod +x claude-cli/claude
HOME="$path_user" PATH="$scratch/claude-cli:$PATH" sh "$archive/install.sh" > /dev/null
for name in ein-install ein-setup; do
  test "$(readlink "$path_user/.claude/skills/$name")" = "$EIN_HOME/skills/$name"
done
cmp "$conflict_codex/hooks.json" codex-before.json
(cd folder-1 && ein memory search --query PORT) > same-project.json
grep -q 'm-local-port' same-project.json
(cd folder-2 && sniffer memory search --query PORT) > other-project.json
if grep -q 'm-local-port' other-project.json; then exit 1; fi
printf 'local edits\n' >> "$EIN_HOME/adapters/codex/hooks.example.json"
sh "$archive/install.sh"
set -- "$EIN_HOME"/backups/*
test "$#" = 1
first_backup=$1
grep -qx 'local edits' "$first_backup/adapters/codex/hooks.example.json"
cmp "$archive/adapters/codex/hooks.example.json" "$EIN_HOME/adapters/codex/hooks.example.json"

# A second successful update must retain its own replaced files, not the first update's.
mkdir "$EIN_HOME/backups/USER1234"
cp -R "$first_backup" "$scratch/outside-backup"
ln -s "$scratch/outside-backup" "$EIN_HOME/backups/LINK1234"
printf 'newest local edits\n' >> "$EIN_HOME/adapters/codex/hooks.example.json"
sh "$archive/install.sh"
test -L "$EIN_HOME/backups/LINK1234"
grep -qx 'local edits' "$scratch/outside-backup/adapters/codex/hooks.example.json"
rmdir "$EIN_HOME/backups/USER1234"
rm "$EIN_HOME/backups/LINK1234"
set -- "$EIN_HOME"/backups/*
if [ "$#" != 1 ]; then
  printf 'Expected one backup after two successful updates; found %s.\n' "$#" >&2
  exit 1
fi
newest_backup=$1
test "$newest_backup" != "$first_backup"
grep -qx 'newest local edits' "$newest_backup/adapters/codex/hooks.example.json"
cmp "$archive/adapters/codex/hooks.example.json" "$EIN_HOME/adapters/codex/hooks.example.json"
# Force a failed rename after the executable has already been upgraded.
printf '#!/bin/sh\necho previous-version\n' > previous-ein
cp previous-ein "$EIN_HOME/bin/ein"
printf '%s\n' main-1-1234567 > previous-tag
cp previous-tag "$EIN_HOME/release-tag"
printf 'modified hook\n' >> "$EIN_HOME/adapters/codex/hooks.example.json"
printf '%s\n' prior-voice-release > "$EIN_HOME/$voice/VALIDATION.md"
mkdir fail-rename
cat > fail-rename/mv <<'WRAPPER'
#!/bin/sh
case "$1" in */.install.*/release-tag) exit 1 ;; esac
exec /bin/mv "$@"
WRAPPER
chmod +x fail-rename/mv
if EIN_UPDATE_FROM="$(cat previous-tag)" EIN_UPDATE_TO="$(cat "$archive/release-tag")" \
    PATH="$scratch/fail-rename:$PATH" sh "$archive/install.sh"; then exit 1; fi
cmp previous-tag "$EIN_HOME/release-tag"
cmp previous-ein "$EIN_HOME/bin/ein"
grep -q 'modified hook' "$EIN_HOME/adapters/codex/hooks.example.json"
grep -qx prior-voice-release "$EIN_HOME/$voice/VALIDATION.md"
grep -qx 'newest local edits' "$newest_backup/adapters/codex/hooks.example.json"
cmp personal-voice.json "$voice_config"
test ! -e "$EIN_HOME/.install.lock"
printf 'tamper test\n' >> "$archive/release-tag"
if EIN_HOME="$scratch/rejected" sh "$archive/install.sh"; then exit 1; fi
test ! -e "$scratch/rejected"
printf '%s\n' 'PASS: install, concurrent install lock, legacy voice upgrade with pending/declined decisions, optional voice failure recovery, voice plugin and examples, standalone voice preview, personal voice config preservation, memory initialization, compiled setup, optional idempotent host hooks, project visibility, reinstall, backup, failed-upgrade rollback and integrity check.'
