import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const transcript = "Ein 기억 검색을 고쳐 줘.\n테스트도 실행해 줘.";
let folder: string;
function executable(name: string, script: string) {
  const file = join(folder, name);
  writeFileSync(file, `#!${process.execPath}\n${script}`, { mode: 0o700 });
  return file;
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "ein-voice-cli-"));
  executable("rec", `import { writeFileSync } from "node:fs";
    const wav = process.argv[process.argv.indexOf("wav") + 1];
    writeFileSync(wav, Buffer.alloc(64)); writeFileSync(process.env.FIXTURE + "/recorded", wav);`);
  executable("herdr", `import { existsSync, writeFileSync, appendFileSync } from "node:fs";
    const [group, command, target, text] = process.argv.slice(2);
    const root = process.env.FIXTURE;
    if (group === "agent" && command === "get" && target === "w2:p1") {
      const changed = process.env.REPLACED && existsSync(root + "/recorded");
      console.log(JSON.stringify({ result: { agent: { pane_id: target, terminal_id: changed ? "t2" : "t1",
        agent: "codex", agent_status: "idle", name: null, interactive_ready: true } } }));
    } else if (group === "pane" && command === "process-info" && text === "w2:p1") {
      console.log(JSON.stringify({ result: { process_info: { pane_id: text, foreground_process_group_id: 42,
        foreground_processes: [{ name: process.env.SHELL_FOCUSED && existsSync(root + "/recorded") ? "zsh" : "codex" }] } } }));
    } else if ((group === "pane" && command === "send-text") || (group === "agent" && command === "prompt")) {
      appendFileSync(root + "/delivery", JSON.stringify({ group, command, target, text }) + "\\n");
    } else process.exit(2);`);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

async function invoke(options: { mode?: string; target?: boolean; replaced?: boolean; silent?: boolean; review?: boolean; shell?: boolean }) {
  const config = join(folder, "voice.json");
  writeFileSync(config, JSON.stringify({
    recording: { binary: join(folder, "rec") },
    stt: { kind: "command", binary: executable("stt", `
      if (Bun.file(process.argv[2]).size !== 64) process.exit(1);
      console.log(${JSON.stringify(options.silent ? "" : transcript)});`), args: ["{audio}"] },
    cleanup: { kind: "none" }, herdr: { delivery: options.mode, review: options.review },
  }));
  const child = Bun.spawn([process.execPath, "src/cli.ts", "voice", "record", "--config", config,
    ...(options.target ? ["--target", "w2:p1"] : [])], {
    env: { ...process.env, PATH: folder + ":" + process.env.PATH, FIXTURE: folder,
      REPLACED: options.replaced ? "1" : "", SHELL_FOCUSED: options.shell ? "1" : "", EIN_CONFIG: join(folder, "no-slack.json") },
    stdout: "pipe", stderr: "pipe", stdin: "ignore",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

test("record previews the transcript without a target and removes the temporary recording", async () => {
  const result = await invoke({});
  expect(result.code).toBe(0);
  expect(result.stdout.trim()).toBe(transcript);
  expect(existsSync(join(folder, "delivery"))).toBe(false);
  expect(existsSync(readFileSync(join(folder, "recorded"), "utf8"))).toBe(false);
});

test.each([
  [undefined, "agent", "prompt", transcript],
  ["pane-send-text", "pane", "send-text", transcript.replace("\n", " ")],
] as const)("record delivers once using %s", async (mode, group, command, text) => {
  const result = await invoke({ ...(mode ? { mode } : {}), target: true });
  expect(result.code).toBe(0);
  expect(JSON.parse(readFileSync(join(folder, "delivery"), "utf8"))).toEqual({ group, command, target: "w2:p1", text });
});

test.each([{ replaced: true }, { silent: true }, { review: true }])(
  "record prevents delivery on a replaced pane, empty speech or unattended review (%j)", async options => {
    expect((await invoke({ ...options, target: true })).code).not.toBe(0);
    expect(existsSync(join(folder, "delivery"))).toBe(false);
  });

test("insert stops when the agent has exited to a shell even if Herdr still reports its old label", async () => {
  expect((await invoke({ target: true, shell: true, mode: "pane-send-text" })).code).not.toBe(0);
  expect(existsSync(join(folder, "delivery"))).toBe(false);
});
