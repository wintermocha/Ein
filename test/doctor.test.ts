import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPeerTLS } from "./fixtures/sdk-peer";

const tokens = { app: "xapp-1-AEIN-fixture-private-doctor", bot: "xoxb-fixture-private-doctor" };
const config = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [], runner: "claude" };
let home: string;
let configPath: string;
let bin: string;
let peer: ReturnType<typeof startPeerTLS> | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ein-doctor-"));
  configPath = join(home, "config.json");
  bin = join(home, ".ein", "bin");
  mkdirSync(bin, { recursive: true });
});

afterEach(async () => {
  await peer?.stop();
  peer = undefined;
  rmSync(home, { force: true, recursive: true });
});

function snapshot() {
  return readdirSync(home, { recursive: true, encoding: "utf8" }).sort().map(relative => {
    const path = join(home, relative);
    const info = statSync(path);
    return [relative, info.mode, info.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : null];
  });
}

async function doctor(env: Record<string, string> = {}) {
  const before = snapshot();
  const redirect = peer ? ["--preload", join(import.meta.dir, "fixtures/sdk-slack-redirect.ts")] : [];
  const child = Bun.spawn([process.execPath, "--no-env-file", ...redirect, join(import.meta.dir, "../src/cli.ts"), "doctor"], {
    cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 12_000,
    env: { HOME: home, PATH: bin, EIN_CONFIG: configPath, EIN_HOME: join(home, ".ein"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...(peer && { EIN_TEST_SLACK_API: peer.apiUrl, NODE_EXTRA_CA_CERTS: peer.caFile,
        EIN_APP_TOKEN: tokens.app, EIN_BOT_TOKEN: tokens.bot }), ...env },
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  const output = stdout + stderr;
  expect(output).not.toContain(tokens.app);
  expect(output).not.toContain(tokens.bot);
  expect(output).not.toContain("private-diagnostic-marker");
  expect(snapshot()).toEqual(before);
  return { code, output };
}

function executable(name: string, script: string) {
  writeFileSync(join(bin, name), "#!/bin/sh\n" + script + "\n", { mode: 0o700 });
}

function herdr(running: boolean, claude = "current (v11)") {
  executable("herdr", `if [ "$*" = "integration status" ]; then
  echo 'codex: not installed (/fixture/codex-hook.sh)'; echo 'claude: ${claude} (/fixture/claude-hook.sh)'; exit 0
fi
[ "$*" = "--session ein status server --json" ] || exit 2
echo '{"running":${running}}'`);
}

function sniffer(ready: boolean) {
  executable("sniffer", `[ "$*" = "doctor --host claude" ] || exit 2
echo '{"local_capabilities_ready":${ready},"note":"private-diagnostic-marker"}'`);
}

function configure() {
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  herdr(true);
  sniffer(true);
  executable("claude", 'echo called > "$HOME/unexpected-agent-launch"');
  const voiceDir = join(home, ".config/ein");
  mkdirSync(voiceDir, { recursive: true });
  writeFileSync(join(voiceDir, "voice.json"), JSON.stringify({
    stt: { kind: "command", argv: ["claude"] }, cleanup: { kind: "none" }, recording: { binary: "claude" },
  }));
  peer = startPeerTLS({ tokens });
  return peer;
}

test.each(["missing", "corrupt"])("%s config still reports independent local checks without repairing files", async state => {
  if (state === "corrupt") writeFileSync(configPath, "private-diagnostic-marker {");
  herdr(true);
  const { code, output } = await doctor();
  expect(code).toBe(1);
  expect(output).toContain("[실패] 설정 파일 ·");
  expect(output).toContain("[통과] herdr ·");
  expect(output).toContain("[경고] Sniffer ·");
  expect(output).toContain("[경고] Cue ·");
});

test("validates both Slack credentials, the selected runner and local readiness without consuming Slack events", async () => {
  const slack = configure();
  const { code, output } = await doctor();
  expect(code).toBe(0);
  for (const label of ["설정 파일", "설정 파일 권한", "Slack 봇 토큰", "Slack 앱 토큰", "claude", "herdr", "herdr Claude 연동", "Sniffer", "Cue"]) {
    expect(output).toContain(`[통과] ${label} ·`);
  }
  expect(slack.calls.map(call => call.method).sort()).toEqual(["apps.connections.open", "auth.test"]);
  expect(slack.connections).toBe(0);
});

test.each([
  { kind: "봇", key: "EIN_BOT_TOKEN", invalid: "xoxb-private-diagnostic-marker", other: "앱" },
  { kind: "앱", key: "EIN_APP_TOKEN", invalid: "xapp-private-diagnostic-marker", other: "봇" },
])("reports only the rejected Slack $kind credential when its token has the correct prefix", async ({ kind, key, invalid, other }) => {
  configure();
  const { code, output } = await doctor({ [key]: invalid });
  expect(code).toBe(1);
  expect(output).toContain(`[실패] Slack ${kind} 토큰 ·`);
  expect(output).toContain(`[통과] Slack ${other} 토큰 ·`);
  expect(output).toContain("[통과] Cue ·");
});

test.each([
  { field: "team", value: "TOTHER", kind: "봇", other: "앱" },
  { field: "botUser", value: "UOTHER", kind: "봇", other: "앱" },
  { field: "appId", value: "AOTHER", kind: "앱", other: "봇" },
])("flags a valid Slack credential that belongs to a different $field", async ({ field, value, kind, other }) => {
  configure();
  writeFileSync(configPath, JSON.stringify({ ...config, [field]: value }));
  const { code, output } = await doctor();
  expect(code).toBe(1);
  expect(output).toContain(`[실패] Slack ${kind} 토큰 ·`);
  expect(output).toContain(`[통과] Slack ${other} 토큰 ·`);
});

test("reports unsafe file permissions, a stopped herdr and a missing configured runner", async () => {
  configure();
  chmodSync(configPath, 0o666);
  herdr(false);
  rmSync(join(bin, "claude"));
  const { code, output } = await doctor();
  expect(code).toBe(1);
  for (const label of ["설정 파일 권한", "herdr", "claude"]) expect(output).toContain(`[실패] ${label} ·`);
});

test("a Claude runner without herdr's Claude integration fails with its install command", async () => {
  configure();
  herdr(true, "not installed");
  const { code, output } = await doctor();
  expect(code).toBe(1);
  expect(output).toMatch(/\[실패\] herdr Claude 연동 · .*herdr integration install claude/u);
  writeFileSync(configPath, JSON.stringify({ ...config, runner: "codex" }), { mode: 0o600 });
  expect((await doctor()).output).not.toContain("herdr Claude 연동");
});

test("an installed but unready Sniffer and an incomplete Cue configuration produce warnings", async () => {
  configure();
  sniffer(false);
  writeFileSync(join(home, ".config/ein/voice.json"), JSON.stringify({ recording: { binary: "/private-diagnostic-marker" } }));
  const { code, output } = await doctor();
  expect(code).toBe(0);
  expect(output).toContain("[경고] Sniffer ·");
  expect(output).toContain("[경고] Cue ·");
});
