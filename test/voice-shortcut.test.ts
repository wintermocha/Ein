import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkVoiceShortcut, setVoiceShortcut } from "../src/voice-shortcut";

let directory: string;
let path: string;
let binary: string;
const originalBinary = process.env.HERDR_BIN_PATH;
const originalPath = process.env.HERDR_CONFIG_PATH;
const userConfig = '# 개인 키 설정\n[keys]\nnew_tab = "prefix+t"';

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
    key: "f8", type: "popup", command: expect.stringContaining("voice record --active-pane"),
  })] } });
  await setVoiceShortcut(false);
  expect(readFileSync(target, "utf8")).toBe(userConfig);
  expect(lstatSync(path).isSymbolicLink()).toBe(true);
  expect(statSync(target).mode & 0o777).toBe(0o640);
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
  expect(readFileSync(path, "utf8")).toContain("voice record --active-pane");
});

test("disable preserves an edited shortcut and unrelated commands", async () => {
  writeFileSync(path, userConfig);
  await setVoiceShortcut(true);
  const edited = readFileSync(path, "utf8").replace("voice record --active-pane", "something personal");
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
  'server reload-config') if grep -q 'voice record' "${config}"; then echo active; else echo restored; fi >> '${directory}/changes' ;;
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
