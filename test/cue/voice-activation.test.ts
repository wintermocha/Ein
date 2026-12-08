import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const cli = join(import.meta.dir, "../../src/cli.ts");
let root: string;
let config: string;
let keymap: string;
let decision: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ein-voice-choice-"));
  const home = join(root, "install");
  const settings = join(root, ".config/ein");
  mkdirSync(settings, { recursive: true });
  config = join(settings, "voice.json");
  keymap = join(root, "herdr.toml");
  decision = join(home, "voice/activation");
  const herdr = join(root, "herdr");
  writeFileSync(herdr, '#!/bin/sh\nif [ "$1" = status ]; then echo \'{"running":false}\'; fi\n', { mode: 0o700 });
  writeFileSync(config, JSON.stringify({ recording: { binary: process.execPath },
    stt: { kind: "command", argv: [process.execPath] }, cleanup: { kind: "none" } }));
  env = { ...process.env, HOME: root, EIN_HOME: home, HERDR_BIN_PATH: herdr, HERDR_CONFIG_PATH: keymap, CI: "" };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(action: string, command = "cue", environment = env) {
  return Bun.spawnSync([process.execPath, cli, command, action], { env: environment, stdin: Buffer.from("y\n"), stdout: "pipe", stderr: "pipe" });
}

function pressShortcut() {
  return Bun.spawnSync([process.execPath, cli, "voice", "record", "--active-pane"], { env, stdin: "ignore", stderr: "pipe", timeout: 10_000 });
}

// Saving the decision fails after the shortcut is applied while the voice directory is read-only.
function withReadOnlyDecision<T>(action: () => T): T {
  chmodSync(dirname(decision), 0o500);
  try { return action(); }
  finally { chmodSync(dirname(decision), 0o700); }
}

test("unattended installation stays pending even with yes on stdin; an opted-out update leaves the shortcut alone", () => {
  expect(run("setup").exitCode).toBe(0);
  expect(existsSync(decision)).toBe(false);
  expect(existsSync(keymap)).toBe(false);
  const pendingShortcut = pressShortcut();
  expect(pendingShortcut.exitCode).toBe(1);
  expect(pendingShortcut.stderr.toString()).toContain("cue enable");
  expect(run("disable").exitCode).toBe(0);
  expect(readFileSync(decision, "utf8").trim()).toBe("disabled");
  const staleShortcut = pressShortcut();
  expect(staleShortcut.exitCode).toBe(1);
  expect(staleShortcut.stderr.toString()).toContain("cue enable");
  expect(run("setup").exitCode).toBe(0);
  expect(existsSync(keymap)).toBe(false);
});

test("enable, update and disable preserve the user's voice configuration and unrelated Herdr settings", () => {
  const voice = readFileSync(config, "utf8");
  const original = '# personal Herdr configuration\n';
  writeFileSync(keymap, original);
  expect(run("enable", "voice").exitCode).toBe(0);
  expect(readFileSync(decision, "utf8").trim()).toBe("enabled");
  const active = readFileSync(keymap, "utf8");
  expect(Bun.TOML.parse(active)).toMatchObject({ keys: { command: [{ key: "f8", type: "popup" }] } });
  expect(run("setup").exitCode).toBe(0);
  expect(readFileSync(keymap, "utf8")).toBe(active);
  expect(run("disable").exitCode).toBe(0);
  expect(readFileSync(keymap, "utf8")).toBe(original);
  expect(readFileSync(config, "utf8")).toBe(voice);
});

test("a failed activation keeps the previous decision and an explicit retry can enable it", () => {
  expect(run("disable").exitCode).toBe(0);
  const usable = readFileSync(config, "utf8");
  writeFileSync(config, JSON.stringify({ recording: { binary: join(root, "missing-rec") } }));
  expect(run("enable").exitCode).toBe(1);
  expect(existsSync(keymap)).toBe(false);
  expect(readFileSync(decision, "utf8").trim()).toBe("disabled");
  writeFileSync(config, usable);
  expect(run("enable").exitCode).toBe(0);
  expect(readFileSync(decision, "utf8").trim()).toBe("enabled");
});

test("an enable whose decision cannot be saved removes F8 from the file and the running Herdr", () => {
  const reloads = join(root, "reloads");
  writeFileSync(join(root, "herdr"), `#!/bin/sh
case "$1 $2" in
  'status server') echo '{"running":true}' ;;
  'server reload-config') if grep -q 'cue record' '${keymap}'; then echo active; else echo restored; fi >> '${reloads}' ;;
esac
`);
  const original = "# personal Herdr configuration\n";
  writeFileSync(keymap, original);
  expect(run("disable").exitCode).toBe(0);
  expect(withReadOnlyDecision(() => run("enable")).exitCode).toBe(1);
  expect(readFileSync(keymap, "utf8")).toBe(original);
  expect(readFileSync(reloads, "utf8")).toBe("active\nrestored\n");
  expect(readFileSync(decision, "utf8").trim()).toBe("disabled");
  rmSync(keymap);
  expect(withReadOnlyDecision(() => run("enable")).exitCode).toBe(1);
  expect(existsSync(keymap)).toBe(false);
  expect(run("enable").exitCode).toBe(0);
  expect(readFileSync(decision, "utf8").trim()).toBe("enabled");
});

test("setup removes an F8 that an interrupted change left next to a disabled decision", () => {
  expect(run("enable").exitCode).toBe(0);
  writeFileSync(decision, "disabled\n");
  expect(pressShortcut().exitCode).toBe(1);
  expect(run("setup").exitCode).toBe(0);
  expect(readFileSync(keymap, "utf8")).not.toContain("cue record");
});

test("a failed disable restores the exact F8 even when it launches another installation", () => {
  expect(run("enable", "cue", { ...env, EIN_HOME: join(root, "other-install") }).exitCode).toBe(0);
  const foreign = readFileSync(keymap, "utf8");
  expect(foreign).toContain("other-install");
  mkdirSync(dirname(decision), { recursive: true });
  writeFileSync(decision, "enabled\n");
  expect(withReadOnlyDecision(() => run("disable")).exitCode).toBe(1);
  expect(readFileSync(keymap, "utf8")).toBe(foreign);
  expect(readFileSync(decision, "utf8").trim()).toBe("enabled");
});

test("a disable whose decision cannot be saved keeps F8 together with the enabled decision", () => {
  expect(run("enable").exitCode).toBe(0);
  const active = readFileSync(keymap, "utf8");
  expect(withReadOnlyDecision(() => run("disable")).exitCode).toBe(1);
  expect(readFileSync(keymap, "utf8")).toBe(active);
  expect(readFileSync(decision, "utf8").trim()).toBe("enabled");
});
