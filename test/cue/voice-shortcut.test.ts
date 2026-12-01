import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkVoiceShortcut, setVoiceShortcut } from "../../src/cue/shortcut";

let directory: string;
let path: string;
let binary: string;
const originalBinary = process.env.HERDR_BIN_PATH;
const originalPath = process.env.HERDR_CONFIG_PATH;
const userConfig = '# 개인 키 설정\n[keys]\nnew_tab = "prefix+t"';
const legacyBinding = `
# Ein voice F8 / 8b91a2ef6d1be8a6a79fb643896b7f7cc77dcab65425a123f27ac914a8300215
[[keys.command]]
key = "f8"
type = "popup"
command = "exec /usr/bin/env 'EIN_HOME=/old/install' 'EIN_CONFIG=/old/.config/ein/config.json' '/old/install/bin/ein' voice record --active-pane"
description = "Ein voice"
# End Ein voice F8
`;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ein-shortcut-test-"));
  path = join(directory, "config.toml");
  binary = join(directory, "fake-herdr");
  process.env.HERDR_BIN_PATH = binary;
  process.env.HERDR_CONFIG_PATH = path;
  writeFileSync(binary, `#!/bin/sh
case "$1 $2" in
  'config check')
    if grep -F 'new_tab = "F8"' "$HERDR_CONFIG_PATH" >/dev/null; then echo 'f8: kept keys.new_tab'; exit 1; fi ;;
  'status server') echo '{"running":true}' ;;
  'server reload-config') test ! -e '${directory}/fail' ;;
  *) exit 12 ;;
esac
`, { mode: 0o700 });
});

afterEach(() => {
  if (originalBinary === undefined) delete process.env.HERDR_BIN_PATH; else process.env.HERDR_BIN_PATH = originalBinary;
  if (originalPath === undefined) delete process.env.HERDR_CONFIG_PATH; else process.env.HERDR_CONFIG_PATH = originalPath;
  rmSync(directory, { recursive: true, force: true });
});

test("enable twice installs a single direct popup and disable restores the original bytes through a symlink", async () => {
  const target = join(directory, "my config.toml");
  writeFileSync(target, userConfig, { mode: 0o640 });
  symlinkSync(target, path);
  checkVoiceShortcut();
  expect(readFileSync(target, "utf8")).toBe(userConfig);
  await setVoiceShortcut(true);
  await setVoiceShortcut(true);
  const config = Bun.TOML.parse(readFileSync(path, "utf8"));
  expect(config).toEqual({ keys: { new_tab: "prefix+t", command: [expect.objectContaining({
    key: "f8", type: "popup", description: "Ein Cue", command: expect.stringContaining("cue record --active-pane"),
  })] } });
  await setVoiceShortcut(false);
  expect(readFileSync(target, "utf8")).toBe(userConfig);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(statSync(target).mode & 0o777).toBe(0o640);
});

test("upgrade replaces the old managed binding and reconciles duplicate managed entries", async () => {
  writeFileSync(path, userConfig + legacyBinding);
  checkVoiceShortcut();
  await setVoiceShortcut(true);
  const migrated = readFileSync(path, "utf8");
  expect(Bun.TOML.parse(migrated)).toMatchObject({ keys: { command: [
    { key: "f8", description: "Ein Cue", command: expect.stringContaining("cue record --active-pane") },
  ] } });
  writeFileSync(path, migrated + legacyBinding);
  await setVoiceShortcut(true);
  expect(readFileSync(path, "utf8")).toBe(migrated);
});

test("disable removes only intact legacy bindings even without Herdr", async () => {
  const edited = legacyBinding.replace("voice record --active-pane", "my custom command");
  writeFileSync(path, userConfig + legacyBinding + edited);
  process.env.HERDR_BIN_PATH = join(directory, "missing");
  await setVoiceShortcut(false);
  expect(readFileSync(path, "utf8")).toBe(userConfig + edited);
});

test("a declined install can run without Herdr or a config directory", async () => {
  process.env.HERDR_BIN_PATH = join(directory, "missing");
  process.env.HERDR_CONFIG_PATH = join(directory, "absent", "config.toml");
  await setVoiceShortcut(false);
  expect(existsSync(join(directory, "absent"))).toBe(false);
});

test("an existing F8 binding fails preflight and stays byte-for-byte intact", async () => {
  const own = '[keys]\nnew_tab = "F8"\n';
  writeFileSync(path, own);
  expect(checkVoiceShortcut).toThrow("F8");
  await expect(setVoiceShortcut(true)).rejects.toThrow("F8");
  await setVoiceShortcut(false);
  expect(readFileSync(path, "utf8")).toBe(own);
});

test("a failed reload rolls back so the next enable can complete", async () => {
  writeFileSync(join(directory, "fail"), "");
  await expect(setVoiceShortcut(true)).rejects.toThrow("Herdr");
  expect(existsSync(path)).toBe(false);
  rmSync(join(directory, "fail"));
  await setVoiceShortcut(true);
  expect(readFileSync(path, "utf8")).toContain("cue record --active-pane");
});

test("disable preserves an edited shortcut and unrelated commands", async () => {
  writeFileSync(path, userConfig);
  await setVoiceShortcut(true);
  const edited = readFileSync(path, "utf8").replace("cue record --active-pane", "something personal");
  writeFileSync(path, edited);
  await setVoiceShortcut(false);
  expect(readFileSync(path, "utf8")).toBe(edited);
});

test("restore the config and reload earlier sessions when applying to a later named session fails", async () => {
  const vars = ["XDG_CONFIG_HOME", "HERDR_SOCKET_PATH", "HERDR_SESSION"] as const;
  const saved = vars.map(key => process.env[key]);
  try {
    delete process.env.HERDR_CONFIG_PATH;
    delete process.env.HERDR_SOCKET_PATH;
    delete process.env.HERDR_SESSION;
    process.env.XDG_CONFIG_HOME = directory;
    const config = join(directory, "herdr/config.toml");
    mkdirSync(join(directory, "herdr"));
    writeFileSync(config, userConfig);
    writeFileSync(binary, `#!/bin/sh
case "$1 $2" in
  'config check') exit 0 ;;
  'session list') echo '{"sessions":[{"name":"default","default":true,"running":true},{"name":"other","default":false,"running":true}]}' ;;
  'server reload-config') if grep -q 'cue record' "${config}"; then echo active; else echo restored; fi >> '${directory}/changes' ;;
  '--session other') exit 1 ;;
  *) exit 12 ;;
esac
`, { mode: 0o700 });
    await expect(setVoiceShortcut(true)).rejects.toThrow("Herdr");
    expect(readFileSync(config, "utf8")).toBe(userConfig);
    expect(readFileSync(join(directory, "changes"), "utf8")).toBe("active\nrestored\n");
  } finally {
    vars.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  }
});
