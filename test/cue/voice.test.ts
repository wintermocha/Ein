import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadVoiceConfig, useEinModel } from "../../src/cue/config";
import { childEnvironment } from "../../src/cue/process";
import { recordAudio } from "../../src/cue/record";
import { pluginTarget, validateTranscript } from "../../src/cue/voice";

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "ein-voice-flow-test-")); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });
const entry = join(import.meta.dir, "../../src/cue/voice.ts");

function config(extra: Record<string, unknown> = {}): string {
  const path = join(folder, "voice.json");
  writeFileSync(path, JSON.stringify({ stt: { kind: "command", argv: ["unused-stt"] }, cleanup: { kind: "none" }, ...extra }));
  return path;
}
function fixture(name: string, source: string): string {
  const path = join(folder, name);
  writeFileSync(path, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return path;
}
function run(args: string[]) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", entry, ...args], {
    cwd: folder, env: childEnvironment(), timeout: 10_000,
  });
  return { code: result.exitCode, out: result.stdout.toString(), error: result.stderr.toString() };
}
function wav(): string {
  const bytes = Buffer.alloc(32044);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(32000, 40);
  const path = join(folder, "voice.wav"); writeFileSync(path, bytes); return path;
}

function fakeHerdr(): { binary: string; log: string } {
  const log = join(folder, "sent.jsonl");
  const binary = fixture("herdr", `import {appendFileSync} from 'node:fs';
const args=process.argv.slice(2);
const agent={pane_id:'pane-test',terminal_id:'terminal-test',agent:'codex',agent_status:'idle'};
if(args[0]==='agent'&&args[1]==='get') console.log(JSON.stringify({result:{agent}}));
else if(args[1]==='process-info') console.log(JSON.stringify({result:{process_info:{pane_id:'pane-test',shell_pid:100,foreground_process_group_id:200,foreground_processes:[{pid:200,name:'codex',argv0:'codex',argv:['codex']}]}}}));
else if(args[1]==='prompt'||args[1]==='send-text'){appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');console.log(JSON.stringify({result:{agent}}));}
else process.exit(2);`);
  return { binary, log };
}

test("configured default submits a multiline prompt once without a review keystroke", () => {
  const herdr = fakeHerdr();
  const path = join(folder, "input.txt"); writeFileSync(path, "첫째 줄\n둘째 줄");
  const result = run(["text", "--text-file", path, "--config", config({ herdr: { binary: herdr.binary } }), "--target", "pane-test"]);
  expect(result.code).toBe(0);
  expect(readFileSync(herdr.log, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([["agent", "prompt", "pane-test", "첫째 줄\n둘째 줄"]]);
  expect(result.out).not.toContain("[e 수정]");
});

test("config can select text insertion without Enter, and CLI delivery can override it", () => {
  const herdr = fakeHerdr();
  const path = join(folder, "input.txt"); writeFileSync(path, "첫째 줄\n둘째 줄");
  const cfg = config({ herdr: { binary: herdr.binary, delivery: "pane-send-text" } });
  const args = ["text", "--text-file", path, "--config", cfg, "--target", "pane-test"];
  expect(run(args).code).toBe(0);
  expect(run([...args, "--delivery", "agent-prompt"]).code).toBe(0);
  expect(readFileSync(herdr.log, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([
    ["pane", "send-text", "pane-test", "첫째 줄 둘째 줄"],
    ["agent", "prompt", "pane-test", "첫째 줄\n둘째 줄"],
  ]);
});

test("a different native cleanup provider is rejected before invoking its model", () => {
  const herdr = fakeHerdr();
  const marker = join(folder, "wrong-provider");
  const cleanup = fixture("wrong-cleanup", `await Bun.write(${JSON.stringify(marker)},'called'); console.log('text');`);
  const path = join(folder, "input.txt"); writeFileSync(path, "초안");
  const result = run(["text", "--text-file", path, "--config", config({ herdr: { binary: herdr.binary }, cleanup: { kind: "claude", binary: cleanup } }), "--target", "pane-test"]);
  expect(result.code).toBe(1);
  expect(result.error).toContain("cleanup.kind를 codex");
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(herdr.log)).toBe(false);
});

test("default config has a 120 second cap, auto prompt delivery and memory model settings", async () => {
  const result = await loadVoiceConfig(config({ cleanup: { kind: "codex" } }));
  expect(result.recording.maxSeconds).toBe(120);
  expect(result.herdr).toEqual({ delivery: "agent-prompt", review: false });
  expect(result.cleanup).toEqual({ kind: "codex", model: "gpt-6-luna", effort: "low", serviceTier: "fast" });
  for (const bad of [{ recording: { maxSeconds: 121 } }, { recording: { seconds: 8, maxSeconds: 120 } }, { herdr: { delivery: "shell" } }, { herdr: { review: "false" } }]) {
    await expect(loadVoiceConfig(config(bad))).rejects.toThrow();
  }
});

test("all native cleanup examples stay on local STT without API-key settings", async () => {
  for (const [name, host] of [["config.example.json", "claude"], ["config.codex.example.json", "codex"], ["config.agy.example.json", "agy"]] as const) {
    const result = await loadVoiceConfig(join(import.meta.dir, "../../examples/herdr-voice", name));
    expect(result.stt.kind).toBe("whisper");
    expect(result.cleanup.kind).toBe(host);
    expect("apiKeyEnv" in result.stt).toBe(false);
  }
});

test("offline demo needs no settings, microphone, model or Herdr", () => {
  const result = run(["demo"]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("준비된 예시");
  expect(result.out).toContain("초안 검토");
  expect(run(["demo", "--target", "pane-a"]).code).toBe(1);
});

test("audio file → selected STT → selected cleanup → saved preview uses real process boundaries", () => {
  const stt = fixture("stt", `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(folder, "stt.json"))},JSON.stringify(process.argv.slice(2))); console.log('어 아인 샘플 만들어줘');`);
  const cleanup = fixture("cleanup", `import {writeFileSync} from 'node:fs'; const input=await Bun.stdin.text(); writeFileSync(${JSON.stringify(join(folder, "cleanup.txt"))},input); console.log('Ein 샘플을 만들어줘.');`);
  const file = wav(); const draft = join(folder, "draft.txt");
  const result = run(["file", "--config", config({ stt: { kind: "command", argv: [stt, "{audio}"] }, cleanup: { kind: "command", argv: [cleanup] }, hints: ["Ein"] }), "--audio", file, "--write-draft", draft]);
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(join(folder, "stt.json"), "utf8"))).toEqual([file]);
  expect(readFileSync(join(folder, "cleanup.txt"), "utf8")).toContain('"transcript":"어 아인 샘플 만들어줘"');
  expect(readFileSync(draft, "utf8")).toBe("Ein 샘플을 만들어줘.\n");
  expect(result.out).toContain("미리보기 완료");
  expect(result.out).not.toContain("pane에 초안을 삽입했습니다");
});

test("terminal control bytes in text are rejected before cleanup and never printed", () => {
  const marker = join(folder, "called");
  const cleanup = fixture("cleanup", `await Bun.write(${JSON.stringify(marker)},'called'); console.log('changed');`);
  const path = join(folder, "text.txt"); writeFileSync(path, "hello\x1b[2Jprivate");
  const result = run(["text", "--text-file", path, "--config", config({ cleanup: { kind: "command", argv: [cleanup] } })]);
  expect(result.code).toBe(1);
  expect(existsSync(marker)).toBe(false);
  expect(result.out).not.toContain("\x1b");
  expect(result.error).not.toContain("private");
});

test("failed cleanup does not turn stderr or partial stdout into a draft", () => {
  const cleanup = fixture("failure", "console.log('partial'); console.error('secret-credential'); process.exit(2);");
  const path = join(folder, "text.txt"); writeFileSync(path, "초안");
  const result = run(["text", "--text-file", path, "--config", config({ cleanup: { kind: "command", argv: [cleanup] } }), "--write-draft", join(folder, "draft.txt")]);
  expect(result.code).toBe(1);
  expect(existsSync(join(folder, "draft.txt"))).toBe(false);
  expect(result.out + result.error).not.toContain("secret-credential");
  expect(result.out).not.toContain("partial");
});

test("noninteractive review and submit-without-target fail before model calls", () => {
  const marker = join(folder, "called");
  const cleanup = fixture("cleanup", `await Bun.write(${JSON.stringify(marker)},'called'); console.log('changed');`);
  const path = join(folder, "text.txt"); writeFileSync(path, "초안");
  const args = ["text", "--text-file", path, "--config", config({ cleanup: { kind: "command", argv: [cleanup] }, herdr: { review: true } })];
  expect(run([...args, "--target", "pane-a"]).code).toBe(1);
  expect(run([...args, "--submit"]).code).toBe(1);
  expect(existsSync(marker)).toBe(false);
});

test("saving a preview never overwrites an existing file", () => {
  const path = join(folder, "text.txt"); writeFileSync(path, "초안");
  const draft = join(folder, "draft.txt"); writeFileSync(draft, "existing");
  const result = run(["text", "--text-file", path, "--config", config(), "--write-draft", draft]);
  expect(result.code).toBe(1);
  expect(readFileSync(draft, "utf8")).toBe("existing");
});

test("config permits literal empty args and resolves executable/model paths from config directory", async () => {
  const value = await loadVoiceConfig(config({ stt: { kind: "whisper", modelPath: "models/local.bin", binary: "./whisper-cli" }, cleanup: { kind: "command", argv: ["./cleanup", "--tools", ""] } }));
  expect(value.stt).toEqual({ kind: "whisper", modelPath: join(folder, "models/local.bin"), binary: join(folder, "whisper-cli") });
  expect(value.cleanup).toEqual({ kind: "command", argv: [join(folder, "cleanup"), "--tools", ""] });
});

test("unknown providers/fields fail early", async () => {
  for (const extra of [{ stt: { kind: "claude" } }, { cleanup: { kind: "unknown" } }, { cleanup: { kind: "none", model: "ignored" } }, { secretKey: "not-echoed" }]) {
    await expect(loadVoiceConfig(config(extra))).rejects.toBeInstanceOf(Error);
  }
});

test("Ein import reads selected host launch model only", async () => {
  const loaded = await loadVoiceConfig(config({ cleanup: { kind: "claude" } }));
  const ein = join(folder, "ein.json");
  writeFileSync(ein, JSON.stringify({ runner: "omo", appTokenFile: "private-path", models: { claude: "chosen-main-model", codex: "other-model" } }));
  const result = await useEinModel(loaded, ein);
  expect(result.cleanup).toEqual({ kind: "claude", model: "chosen-main-model", effort: "medium" });
  expect(JSON.stringify(result)).not.toContain("private-path");
});

test("plugin target is taken only from recorded invocation context", () => {
  expect(pluginTarget(JSON.stringify({ focused_pane_id: "pane-original", pane_id: "popup-other" }))).toBe("pane-original");
  for (const context of [undefined, "{}", "not json", '{"focused_pane_id":"--unsafe"}', '{"focused_pane_id":"p\\nother"}']) {
    expect(() => pluginTarget(context)).toThrow();
  }
});

test("recorder uses 16 kHz mono PCM WAV and a bounded explicit duration", async () => {
  const audio = wav();
  const record = fixture("rec", `const args=process.argv.slice(2); await Bun.write(${JSON.stringify(join(folder, "record.json"))},JSON.stringify(args)); await Bun.write(args[args.indexOf('trim')-1],await Bun.file(${JSON.stringify(audio)}).arrayBuffer());`);
  const path = join(folder, "record.wav");
  await recordAudio(path, 5, { binary: record });
  expect(JSON.parse(readFileSync(join(folder, "record.json"), "utf8"))).toEqual(["-q", "-r", "16000", "-c", "1", "-b", "16", "-e", "signed-integer", path, "trim", "0", "5"]);
  await expect(recordAudio(path, 121, { binary: record })).rejects.toThrow();
  await expect(recordAudio(path, 0.5, { binary: record })).rejects.toThrow();
});

test("valid text preserves Korean, numbers, code and line breaks", () => {
  expect(validateTranscript("  승인하지 마.\r\ncount=42; --dry-run  ")).toBe("승인하지 마.\ncount=42; --dry-run");
  expect(() => validateTranscript(" ")).toThrow();
  expect(() => validateTranscript("x".repeat(65537))).toThrow();
});
