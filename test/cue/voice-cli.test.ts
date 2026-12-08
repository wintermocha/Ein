import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const transcript = "Ein 기억 검색을 고쳐 줘.\n테스트도 실행해 줘.";
const wav = Buffer.from("UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAABAA==", "base64");
let folder: string;
function executable(name: string, script: string) {
  const file = join(folder, name);
  writeFileSync(file, `#!${process.execPath}\n${script}`, { mode: 0o700 });
  return file;
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "ein-voice-cli-"));
  executable("rec", `import { writeFileSync } from "node:fs";
    const path = process.argv[process.argv.indexOf("trim") - 1];
    writeFileSync(path, Buffer.from("${wav.toString("base64")}", "base64"));
    writeFileSync(process.env.FIXTURE + "/recorded", path);`);
  executable("herdr", `import { existsSync, writeFileSync, appendFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const session = args[0] === "--session" ? args.splice(0, 2)[1] : process.env.HERDR_SESSION;
    const [group, command, target, text] = args;
    const root = process.env.FIXTURE;
    const agent = process.env.FIXTURE_AGENT || "codex";
    if (process.env.TRACE_ROUTE) appendFileSync(root + "/route", JSON.stringify([session, process.env.HERDR_SOCKET_PATH]) + "\\n");
    if (group === "agent" && command === "get" && target === "w2:p1") {
      const changed = process.env.REPLACED && existsSync(root + "/recorded");
      console.log(JSON.stringify({ result: { agent: { pane_id: target, terminal_id: changed ? "t2" : "t1",
        agent, agent_status: "idle", name: null, interactive_ready: true } } }));
    } else if (group === "pane" && command === "process-info" && text === "w2:p1") {
      const name = process.env.SHELL_FOCUSED && existsSync(root + "/recorded") ? "zsh" : agent;
      console.log(JSON.stringify({ result: { process_info: { pane_id: text, shell_pid: 11, foreground_process_group_id: 42,
        foreground_processes: [{ pid: 42, name, argv0: name, argv: [name] }] } } }));
    } else if (group === "pane" && command === "read" && target === "w2:p1") {
      console.log("OpenAI Codex\\n최근 대화: 프로젝트 이름은 Ein Cue입니다.\\n› 기존 초안");
    } else if ((group === "pane" && command === "send-text") || (group === "agent" && command === "prompt")) {
      appendFileSync(root + "/delivery", JSON.stringify({ group, command, target, text }) + "\\n");
    } else process.exit(2);`);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

// A developer running the suite inside a Herdr pane must not leak that session (or its herdr binary)
// into the fixture; each test injects the Herdr values it needs.
const hostEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HERDR_")));

async function runVoice(args: string[], env: NodeJS.ProcessEnv = {}) {
  const child = Bun.spawn([process.execPath, "src/cli.ts", "cue", ...args], {
    env: { ...hostEnv, PATH: folder + ":" + process.env.PATH, FIXTURE: folder,
      EIN_CONFIG: join(folder, "no-slack.json"), ...env },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

async function invoke(options: { mode?: string; target?: boolean; replaced?: boolean; silent?: boolean; review?: boolean; shell?: boolean }) {
  const config = join(folder, "voice.json");
  writeFileSync(config, JSON.stringify({
    recording: { binary: join(folder, "rec") },
    stt: { kind: "command", binary: executable("stt", `
      if (Bun.file(process.argv[2]).size !== ${wav.byteLength}) process.exit(1);
      console.log(${JSON.stringify(options.silent ? "" : transcript)});`), args: ["{audio}"] },
    cleanup: { kind: "none" }, herdr: { delivery: options.mode, review: options.review },
  }));
  return runVoice(["record", "--config", config,
    ...(options.target ? ["--target", "w2:p1"] : [])], {
    REPLACED: options.replaced ? "1" : "", SHELL_FOCUSED: options.shell ? "1" : "",
  });
}

test("record previews the transcript without a target and removes the temporary recording", async () => {
  const result = await invoke({});
  expect(result.code).toBe(0);
  expect(result.stdout.trim()).toBe(transcript);
  expect(existsSync(join(folder, "delivery"))).toBe(false);
  expect(existsSync(readFileSync(join(folder, "recorded"), "utf8"))).toBe(false);
});

test("F8 keeps the cleaned insertion as a draft and passes only the original pane context to cleanup", async () => {
  const config = join(folder, "cue.json");
  const cleanup = executable("cleanup", `
    const input = await Bun.stdin.text();
    const data = JSON.parse(input.slice(input.lastIndexOf("\\n{") + 1));
    await Bun.write(process.env.FIXTURE + "/context", data.paneContext);
    console.log("Ein Cue를 수정해 줘.");
  `);
  writeFileSync(config, JSON.stringify({
    recording: { binary: join(folder, "rec") },
    stt: { kind: "command", argv: [executable("stt", 'console.log("아인 큐를 수정해 줘.");')] },
    cleanup: { kind: "command", argv: [cleanup] },
  }));
  // F8 records only after a saved approval.
  const home = join(folder, "ein");
  mkdirSync(join(home, "voice"), { recursive: true });
  writeFileSync(join(home, "voice", "activation"), "enabled\n");
  const result = await runVoice(["record", "--config", config, "--active-pane"], {
    HOME: folder, EIN_HOME: home, HERDR_ACTIVE_PANE_ID: "w2:p1", HERDR_SOCKET_PATH: join(folder, "test.sock"),
  });
  expect(result.code).toBe(0);
  const context = readFileSync(join(folder, "context"), "utf8");
  expect(context).toContain("프로젝트 이름은 Ein Cue");
  expect(context).toContain("기존 초안");
  expect(context).not.toContain("아인 큐를 수정");
  expect(JSON.parse(readFileSync(join(folder, "delivery"), "utf8"))).toEqual({
    group: "pane", command: "send-text", target: "w2:p1", text: "Ein Cue를 수정해 줘.",
  });
}, 12_000);

test.each([
  [undefined, "agent", "prompt", transcript],
  ["pane-send-text", "pane", "send-text", transcript.replace("\n", " ")],
] as const)("record delivers once using %s", async (mode, group, command, text) => {
  const result = await invoke({ ...(mode ? { mode } : {}), target: true });
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(join(folder, "delivery"), "utf8"))).toEqual({ group, command, target: "w2:p1", text });
});

test.each([
  [{ replaced: true }, /변경/], [{ silent: true }, /no text/], [{ review: true }, /대화형/],
] as const)("record stops at the expected guard (%j)", async (options, reason) => {
  const result = await invoke({ ...options, target: true });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(reason);
  expect(existsSync(join(folder, "recorded"))).toBe(!("review" in options));
  expect(existsSync(join(folder, "delivery"))).toBe(false);
});

test("insert stops when the agent has exited to a shell even if Herdr still reports its old label", async () => {
  const result = await invoke({ target: true, shell: true, mode: "pane-send-text" });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("foreground");
  expect(existsSync(join(folder, "delivery"))).toBe(false);
});

test.each(["claude", "codex", "agy"])("a fresh %s pane uses local Whisper and selects its own cleanup CLI", async agent => {
  const models = join(folder, "models", "whisper");
  mkdirSync(models, { recursive: true });
  writeFileSync(join(models, "ggml-small.bin"), "model fixture");
  executable("whisper-cli", "");
  executable(agent, "");
  const result = await runVoice(["doctor", "--active-pane"], {
    HOME: folder, HERDR_ACTIVE_PANE_ID: "w2:p1", HERDR_SOCKET_PATH: join(folder, "active.sock"), FIXTURE_AGENT: agent,
    OPENAI_API_KEY: "", GEMINI_API_KEY: "",
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("로컬 STT: whisper-cli");
  expect(result.stdout).toContain("문장 정리: " + agent);
});

test("file uses the v0.2 argv config and saves the preview once", async () => {
  const config = join(folder, "file.json");
  const audio = join(folder, "input.wav");
  const draft = join(folder, "draft.txt");
  writeFileSync(audio, wav);
  const stt = executable("read-audio", `if (Bun.file(process.argv[2]).size !== ${wav.length}) process.exit(1);
    console.log(${JSON.stringify(transcript)});`);
  writeFileSync(config, JSON.stringify({ stt: { kind: "command", argv: [stt, "{audio}"] } }));
  const args = ["file", "--config", config, "--audio", audio, "--write-draft", draft];
  const preview = await runVoice(args);
  expect(preview.code).toBe(0);
  expect(preview.stdout.trim()).toBe(transcript);
  expect(readFileSync(draft, "utf8")).toBe(transcript + "\n");
  writeFileSync(draft, "기존 파일");
  const duplicate = await runVoice(args);
  expect(duplicate.code).not.toBe(0);
  expect(duplicate.stderr).toContain("덮어쓰지");
  expect(readFileSync(draft, "utf8")).toBe("기존 파일");
  expect(existsSync(join(folder, "recorded"))).toBe(false);
});

test.each(["--active-pane", "--plugin-target"])("%s uses the launching socket even when another session has the same pane ID", async flag => {
  const config = join(folder, "text.json");
  const input = join(folder, "transcript.txt");
  writeFileSync(config, JSON.stringify({ stt: { kind: "command", argv: ["missing-transcriber"] }, cleanup: { kind: "none" },
    herdr: { session: "unrelated" } }));
  writeFileSync(input, transcript);
  const result = await runVoice(["text", "--config", config, "--text-file", input, flag], {
    ...(flag === "--active-pane" ? { HERDR_ACTIVE_PANE_ID: "w2:p1" } : { HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: "w2:p1" }) }),
    TRACE_ROUTE: "1",
    HERDR_SOCKET_PATH: join(folder, "launching.sock"), HERDR_SESSION: "launching",
  });
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(join(folder, "delivery"), "utf8"))).toEqual({
    group: "agent", command: "prompt", target: "w2:p1", text: transcript,
  });
  expect(existsSync(join(folder, "recorded"))).toBe(false);
  const calls = readFileSync(join(folder, "route"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(calls.length).toBeGreaterThan(1);
  for (const route of calls) expect(route).toEqual(["launching", join(folder, "launching.sock")]);
});
