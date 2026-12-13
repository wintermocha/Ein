import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let home: string;
let app: string;
let mod: string;
let config: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ein-desktop-"));
  app = join(home, "Herdr Desktop");
  mod = join(app, "mods", "ein");
  config = join(home, "config $& '$' \" 한글.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(...args: string[]) {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "desktop", ...args], {
    env: { HOME: home, HERDR_APP_HOME: app, EIN_HOME: join(home, "Ein's home"), EIN_CONFIG: config, EIN_BOT_TOKEN: "xoxb-private" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
}

test("desktop uses the default Herdr Desktop home and accepts only a single known action", () => {
  app = "";
  const root = join(home, ".config/herdr-app");
  expect(run("--help").out).toContain("desktop install|update|status|uninstall");
  expect(run("install", "--force").code).toBe(1);
  expect(run("uninstall").out).toContain("설치되어 있지 않습니다");
  expect(run("status").out).toContain("desktop install");
  expect(run("update").code).toBe(1);
  expect(existsSync(root)).toBe(false);
  expect(run("install").code).toBe(0);
  expect(existsSync(join(root, "mods/ein/main.js"))).toBe(true);
});

test("install embeds a literal argv and update is explicit, preserving settings and other mods", () => {
  mkdirSync(join(app, "mods/personal"), { recursive: true });
  writeFileSync(join(app, "settings.json"), "personal-settings");
  expect(run("install").out).toContain("Ein 열기");
  expect(run("status").out).toContain("일치");
  expect(run("install").code).toBe(0);
  expect(statSync(mod).mode & 0o777).toBe(0o700);
  const script = join(mod, "main.js");
  const source = readFileSync(script, "utf8");
  const command = ["/usr/bin/env", "EIN_HOME=" + join(home, "Ein's home"), "EIN_CONFIG=" + config,
    process.execPath, "--use-system-ca", resolve("src/cli.ts")];
  expect(source).toContain(JSON.stringify(command));
  expect(source).not.toContain("xoxb-private");
  expect(source).not.toContain("__EIN_ARGV__");
  expect(statSync(script).mode & 0o777).toBe(0o600);
  for (const name of ["mod.json", "memory.js", "operations.js"]) {
    expect(readFileSync(join(mod, name), "utf8")).toBe(readFileSync(join("desktop/mods/ein", name), "utf8"));
  }
  config = join(home, "different.json");
  expect(run("status").out).toContain("desktop update");
  expect(run("install").code).toBe(1);
  expect(readFileSync(script, "utf8")).toBe(source);
  expect(run("update").code).toBe(0);
  expect(readFileSync(script, "utf8")).toContain(config);
  expect(run("uninstall").code).toBe(0);
  expect(readdirSync(join(app, "mods"))).toEqual(["personal"]);
  expect(readFileSync(join(app, "settings.json"), "utf8")).toBe("personal-settings");
});

test("editor files added by Herdr survive updates, removal and reinstallation", () => {
  expect(run("install").code).toBe(0);
  for (const name of ["jsconfig.json", "herdr.d.ts"]) writeFileSync(join(mod, name), "keep");
  config = join(home, "new-config");
  expect(run("update").code).toBe(0);
  expect(run("uninstall").code).toBe(0);
  expect(readdirSync(mod).sort()).toEqual(["herdr.d.ts", "jsconfig.json"]);
  expect(run("install").code).toBe(0);
  expect(readFileSync(join(mod, "jsconfig.json"), "utf8")).toBe("keep");
});

test("foreign or edited mod files are never replaced or deleted", () => {
  mkdirSync(mod, { recursive: true });
  writeFileSync(join(mod, "main.js"), "existing");
  expect(run("install").code).toBe(1);
  renameSync(mod, join(app, "foreign"));
  expect(run("install").code).toBe(0);
  const script = join(mod, "main.js");
  writeFileSync(script, "custom-mod");
  for (const action of ["status", "install", "update", "uninstall"]) {
    const result = run(action);
    expect(result.code).toBe(1);
    expect(result.err).toContain("따로 보관");
    expect(readFileSync(script, "utf8")).toBe("custom-mod");
  }
});

test("refuses symlinked mod destinations or assets and leaves interrupted backups alone", () => {
  mkdirSync(join(app, "personal"), { recursive: true });
  const mods = join(app, "mods");
  symlinkSync(join(app, "personal"), mods);
  expect(run("install").code).toBe(1);
  expect(readdirSync(join(app, "personal"))).toEqual([]);
  renameSync(mods, join(app, "alias"));
  expect(run("install").code).toBe(0);
  const backup = join(app, ".ein-install", "previous");
  mkdirSync(backup, { recursive: true });
  expect(run("uninstall").code).toBe(1);
  expect(existsSync(backup)).toBe(true);
  renameSync(join(app, ".ein-install"), join(app, "recovered"));
  const script = join(mod, "main.js");
  const original = join(home, "original.js");
  renameSync(script, original);
  symlinkSync(original, script);
  expect(run("uninstall").code).toBe(1);
  expect(existsSync(original)).toBe(true);
  renameSync(mod, join(home, "moved"));
  symlinkSync(join(home, "moved"), mod);
  expect(run("install").code).toBe(1);
});

test("a named Slack agent receives a literal pull instruction without the receiver's credentials", () => {
  const bin = join(home, "Ein's home/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "sniffer"), `#!${process.execPath}
    console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.EIN_BOT_TOKEN,
      project: process.env.EIN_SNIFFER_EXPECT_PROJECT }));
  `, { mode: 0o700 });
  expect(run("slack-agent", "demo").code).toBe(1);
  const launch = (name: string) => Bun.spawnSync([process.execPath, "--no-env-file", "src/cli.ts", "desktop", "slack-agent", name], {
    env: { HOME: home, EIN_HOME: join(home, "Ein's home"), EIN_CONFIG: config, EIN_BOT_TOKEN: "xoxb-private",
      EIN_SNIFFER_EXPECT_PROJECT: "demo" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5_000,
  });
  expect(launch("demo; unexpected").exitCode).toBe(1);
  const result = launch("demo_2");
  expect(result.exitCode).toBe(0);
  const output = JSON.parse(result.stdout.toString());
  expect(output.project).toBe("demo");
  expect(output.token).toBeUndefined();
  expect(output.args.slice(0, 3)).toEqual(["run", "codex", "--"]);
  expect(output.args).toHaveLength(4);
  expect(output.args[3]).toContain(resolve("src/cli.ts"));
  expect(output.args[3]).toEndWith(" slack next --session demo_2");
});

test("source project terminal verifies the binding and gives a command usable from another repository", async () => {
  const bin = join(home, "bin");
  const project = join(home, "project");
  mkdirSync(bin);
  mkdirSync(project);
  const cli = resolve("src/cli.ts");
  const shell = join(bin, "shell");
  writeFileSync(shell, '#!/bin/sh\nprintf "%s" "$PWD" > "$HOME/started"\n', { mode: 0o700 });
  writeFileSync(join(bin, "sniffer"), '#!/bin/sh\ntest "$1" = delegate && test "$EIN_SNIFFER_EXPECT_PROJECT" = demo || exit 1\necho "{}"\n',
    { mode: 0o700 });
  let text = "";
  const decoder = new TextDecoder();
  await using terminal = new Bun.Terminal({ data(_, chunk) { text += decoder.decode(chunk, { stream: true }); } });
  const child = Bun.spawn([process.execPath, "--no-env-file", cli, "desktop", "terminal"], {
    cwd: project, terminal, timeout: 5_000, killSignal: "SIGKILL",
    env: { HOME: home, EIN_HOME: home, SHELL: shell, EIN_SNIFFER_EXPECT_PROJECT: "demo" },
  });
  expect(await child.exited).toBe(0);
  expect(text).toContain(cli);
  expect(text).toContain("--help");
  expect(readFileSync(join(home, "started"), "utf8")).toBe(realpathSync(project));
});
