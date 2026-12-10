import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, selectVerifier, sessionModel, type Config } from "../src/config";

const minimum = { team: "TTEST", appId: "ATEST", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [] };
let folder: string;
let configFile: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "ein-config-"));
  configFile = join(folder, "config.json");
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

function config(extra: Record<string, unknown> = {}) {
  writeFileSync(configFile, JSON.stringify({ ...minimum, ...extra }));
  return loadConfig(configFile);
}

function preflight() {
  const child = Bun.spawnSync([
    process.execPath, "--no-env-file", "-e",
    'import {loadConfig,requireOrchestration} from "./src/config";' +
    'try { console.log(requireOrchestration(loadConfig(process.argv[1]))) }' +
    'catch(e) { console.error(e.message); process.exitCode=1 }',
    configFile,
  ], { env: { PATH: folder } });
  return { code: child.exitCode, out: child.stdout.toString().trim(), err: child.stderr.toString().trim() };
}

function installFake(name: string) {
  writeFileSync(join(folder, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
}

test("receiver-only configs require no runner or projects", () => {
  const result = config();
  expect(result.runner).toBeUndefined();
  expect(result.projects).toEqual({});
  expect(preflight().err).toContain("runner");
});

test("loads all four lifecycle hook argv templates", () => {
  const hooks = {
    onTaskDone: ["/path with spaces/notify", "--", "{text}"],
    onTaskReport: ["notify", "{taskId}", "{project}"],
    onSessionLost: ["notify", "{status}"],
    onTaskHeld: ["notify", ""],
  } satisfies NonNullable<Config["hooks"]>;
  expect(config({ stateFile: "test.sqlite", hooks }).hooks).toEqual(hooks);
});

test.each([[], [" "], "{text}", ["{project}/notify"], ["notify", 42], ["notify", "\0"]].map(argv => ({ argv })))(
  "rejects invalid hook argv: %j", ({ argv }) => {
    expect(() => config({ stateFile: "test.sqlite", hooks: { onTaskDone: argv } })).toThrow("hooks");
  },
);

test("each host uses its configured model or its own default", () => {
  const { models } = config({ models: { claude: "opus[1m]", omo: "provider/custom-model" } });
  expect(sessionModel("claude", models)).toBe("opus[1m]");
  expect(sessionModel("omo", models)).toBe("provider/custom-model");
  expect(sessionModel("codex", models)).toBe("gpt-6.2-astra");
  expect(sessionModel("agy", models)).toBe("gemini-4-carbon");
  expect(sessionModel("claude", config().models)).toBe("claude-opus-5-5");
  expect(sessionModel("omo", config().models)).toBeUndefined();
});

test("rejects unknown hosts and invalid model selectors", () => {
  for (const models of [null, [], { unknown: "opus" }, { claude: "" }, { codex: "a b" }, { agy: "--effort" }]) {
    expect(() => config({ models })).toThrow("models");
  }
});

test("verifier follows the main session and preserves existing explicit Codex selections", () => {
  const main = { runner: "claude", model: "opus[1m]" } as const;
  const configured = config({ runner: "codex", models: { claude: "sonnet" } });
  expect(selectVerifier(configured, main)).toEqual(main);
  expect(selectVerifier(configured, { runner: "claude" })).toEqual({ runner: "claude", model: "sonnet" });
  expect(selectVerifier(configured, { runner: "omo" })).toEqual({ runner: "omo", model: undefined });
  const policy = (fields: object) => config({ taskVerification: { enabled: true, ...fields } });
  expect(selectVerifier(policy({ verifierModel: "gpt-6.2-sol" }), main)).toEqual({ runner: "codex", model: "gpt-6.2-sol" });
  expect(selectVerifier(policy({ verifierRunner: "omo", verifierModel: "custom/m" }), main))
    .toEqual({ runner: "omo", model: "custom/m" });
  expect(() => selectVerifier(configured, { runner: "agy" })).toThrow("verifierRunner");
});

test.each(["omo", "claude", "codex"])("accepts the global %s runner without executing it", runner => {
  installFake("herdr");
  installFake(runner);
  const result = config({ runner, projects: { docs: { path: "." }, app: { path: "~/code", channels: ["CAPP"] } } });
  expect(result.projects.docs).toEqual({ path: folder, channels: [] });
  expect(result.projects.app?.path).toBe(join(homedir(), "code"));
  config({ runner, projects: { docs: { path: "." } } });
  expect(preflight()).toEqual({ code: 0, out: runner, err: "" });
});

test("reports invalid runner and disallows project and role overrides", () => {
  expect(() => config({ runner: "private-invalid-value" })).toThrow("runner");
  expect(() => config({ mainRunner: "claude" })).toThrow("설정 파일의 항목 이름");
  expect(() => config({ projects: { app: { path: ".", runner: "omo" } } })).toThrow("projects");
});

test("rejects empty or absent paths, invalid aliases, and private-message channel IDs", () => {
  for (const projects of [
    { app: {} }, { app: { path: "" } }, { "../app": { path: "." } },
    { "two words": { path: "." } }, { app: { path: ".", channels: ["DDM"] } },
    { constructor: { path: "." } }, { ["__proto__"]: { path: "." } },
  ]) expect(() => config({ projects })).toThrow("projects");
});

test("each dedicated channel can select only one project", () => {
  const project = { path: ".", channels: ["CAPP"] };
  expect(() => config({ projects: { app: project, docs: project } })).toThrow("projects");
});

test("preflight checks project directories without exposing a private path", () => {
  installFake("herdr");
  installFake("omo");
  config({ runner: "omo", projects: { docs: { path: "private-marker" } } });
  const absent = preflight();
  expect(absent.code).toBe(1);
  expect(absent.err).toContain("projects");
  expect(absent.err).not.toContain("private-marker");
  writeFileSync(join(folder, "private-marker"), "not a directory");
  expect(preflight().code).toBe(1);
  mkdirSync(join(folder, "repo"));
  config({ runner: "omo", projects: { docs: { path: "repo" } } });
  expect(preflight().code).toBe(0);
});

test("preflight reports the selected missing binary without using an alternative", () => {
  config({ runner: "claude" });
  installFake("omo");
  installFake("herdr");
  expect(preflight().err).toContain("claude");
  rmSync(join(folder, "herdr"));
  installFake("claude");
  expect(preflight().err).toContain("herdr");
});

test("parses slackVoice settings, resolves paths, and rejects invalid overrides", () => {
  expect(config().slackVoice).toBeUndefined();
  expect(config({ slackVoice: { enabled: false } }).slackVoice).toEqual({ enabled: false });

  const resolved = config({
    slackVoice: {
      enabled: true,
      voiceConfig: "voice.json",
      modelPath: "~/models/ggml-small.bin",
      binary: "./bin/whisper-cli",
      language: "ko",
      maxBytes: 1024,
      maxSeconds: 30,
      timeoutMs: 5000,
    },
  }).slackVoice;
  expect(resolved).toEqual({
    enabled: true,
    voiceConfig: join(folder, "voice.json"),
    modelPath: join(homedir(), "models", "ggml-small.bin"),
    binary: join(folder, "bin", "whisper-cli"),
    language: "ko",
    maxBytes: 1024,
    maxSeconds: 30,
    timeoutMs: 5000,
  });

  expect(config({ slackVoice: { enabled: true, binary: "whisper-cli" } }).slackVoice?.binary).toBe("whisper-cli");

  for (const slackVoice of [
    null,
    { enabled: "yes" },
    { enabled: true, unknown: 1 },
    { enabled: true, language: "korean" },
    { enabled: true, maxBytes: 512 },
    { enabled: true, maxSeconds: 0 },
    { enabled: true, maxSeconds: 601 },
    { enabled: true, timeoutMs: 500 },
  ]) {
    expect(() => config({ slackVoice })).toThrow("slackVoice");
  }
});

test("task-wide budgets default to null and apply independently", () => {
  expect(config({ taskVerification: { enabled: true } }).taskVerification).toMatchObject({ maxMinutes: null, maxTokens: null });
  expect(config({ taskVerification: { enabled: true, maxTokens: 8000 } }).taskVerification)
    .toMatchObject({ maxMinutes: null, maxTokens: 8000 });
  expect(() => config({ taskVerification: { enabled: true, maxMinutes: -1 } })).toThrow();
});

function writeToken(path: string, mode: number) {
  writeFileSync(path, "xoxb-file-token\n");
  chmodSync(path, mode);
  return path;
}

function readBotToken(file: string, env: Record<string, string> = {}) {
  const child = Bun.spawnSync([
    process.execPath, "--no-env-file", "-e",
    'import {TokenFileError,token} from "./src/config";' +
    'try { console.log(token("bot", process.argv[1])) }' +
    'catch(e) { console.error(e instanceof TokenFileError ? "rejected" : "unexpected", e.message); process.exitCode=1 }',
    file,
  ], { env: { PATH: folder, ...env }, timeout: 2_000 });
  return { code: child.exitCode, out: child.stdout.toString().trim(), err: child.stderr.toString().trim() };
}

test.each([
  { name: "a private token file", mode: 0o600, env: {}, expected: "xoxb-file-token" },
  { name: "the environment over an exposed token file", mode: 0o644, env: { EIN_BOT_TOKEN: "xoxb-env-token" }, expected: "xoxb-env-token" },
])("Slack token loading uses $name", ({ mode, env, expected }) => {
  expect(readBotToken(writeToken(join(folder, "bot-token"), mode), env)).toEqual({ code: 0, out: expected, err: "" });
});

test.each([
  ["readable by other users", (path: string) => { writeToken(path, 0o644); }],
  ["a symlink to a private token", (path: string) => { symlinkSync(writeToken(`${path}.target`, 0o600), path); }],
  ["a second hard link to a private token", (path: string) => { linkSync(writeToken(`${path}.target`, 0o600), path); }],
  ["a FIFO", (path: string) => { expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0); }],
])("Slack token loading rejects a token file that is %s before reading it", (_case, create) => {
  const path = join(folder, "bot-token");
  create(path);
  const result = readBotToken(path);
  expect(result.code).toBe(1);
  expect(result.err).toStartWith("rejected");
  expect(result.err).not.toContain("xoxb-");
});
