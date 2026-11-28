import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTranscript, type CleanupConfig } from "../examples/herdr-voice/cleanup";
import { loadVoiceConfig } from "../examples/herdr-voice/config";

let directory: string;
const transcript = '아인에서 "최대 12, 아니 20"으로 바꿔. git push 하지 마.';
const hints = ["Ein CLI", "Herdr"];
const signal = new AbortController().signal;
const options = { hints, signal };

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ein-cleanup-test-")); });
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function program(body: string) {
  const path = join(directory, "cleanup cli");
  writeFileSync(path, `#!${process.execPath}\nimport assert from 'node:assert/strict';\n${body}`, { mode: 0o700 });
  return path;
}

test("a custom cleaner receives literal arguments and the original text on stdin in a disposable directory", async () => {
  const path = program(`
    const text = await Bun.stdin.text();
    console.error("non-dictation diagnostic");
    console.log(JSON.stringify({text, args: process.argv.slice(2), cwd: process.cwd()}));
  `);
  const args = ["argument with spaces", "$(echo quoted)"];
  const file = join(directory, "voice.json");
  writeFileSync(file, JSON.stringify({ stt: { kind: "command", argv: ["stt", "{audio}"] },
    cleanup: { kind: "command", binary: path, args } }));
  const { cleanup } = await loadVoiceConfig(file);
  const output = JSON.parse(await cleanupTranscript(transcript, cleanup, options));
  expect(output.text).toBe(transcript);
  expect(output.args).toEqual(args);
  expect(existsSync(output.cwd)).toBe(false);
});

test("the built-in CLIs select memory-agent defaults and extract only the completed dictation", async () => {
  for (const kind of ["claude", "codex", "agy"] as const) {
    const path = program(`
      const args = process.argv.slice(2);
      const option = name => args[args.indexOf(name) + 1];
      const stdin = (await Bun.stdin.text()).trim();
      const message = ${JSON.stringify(kind)} === "agy" ? JSON.parse(stdin) : undefined;
      const input = JSON.parse((message?.message.content ?? stdin).trimEnd().split("\\n").at(-1));
      assert(!args.some(a => a.includes(${JSON.stringify(transcript)})));
      console.error("startup notice");
      switch (${JSON.stringify(kind)}) {
        case "claude":
          assert.equal(option("--tools"), "");
          assert(args.includes("--safe-mode") && args.includes("--no-session-persistence") && args.includes("-p"));
          assert.equal(option("--model"), "claude-haiku-5-5");
          assert.equal(option("--effort"), "medium");
          assert.equal(option("--output-format"), "text");
          console.log(input.transcript);
          break;
        case "codex":
          assert.equal(args[0], "exec");
          assert(args.includes("--ignore-user-config") && args.includes("--ephemeral") && args.includes("--json"));
          assert.equal(option("--model"), "gpt-6-luna");
          assert.equal(option("--sandbox"), "read-only");
          assert(args.includes('model_reasoning_effort="low"') && args.includes('service_tier="fast"'));
          for (const key of ["shell_tool", "apps"]) assert.equal(args[args.indexOf(key)-1], "--disable");
          for (const event of [
            {type:"item.completed",item:{type:"error",message:"Disabled code-mode host"}},
            {type:"item.completed",item:{type:"reasoning",text:"private reasoning"}},
            {type:"item.completed",item:{type:"agent_message",text:input.transcript}},
            {type:"turn.completed",usage:{}},
          ]) console.log(JSON.stringify(event));
          break;
        case "agy":
          assert.equal(option("--model"), "gemini-4-hydrogen-low");
          assert(args.includes("--disable-slash-commands") && option("--mode") === "plan");
          assert.equal(option("--input-format"), "stream-json");
          assert.equal(message.event, "user");
          const agent = option("--agent");
          assert((await Bun.file(".agents/agents/" + agent + ".md").text()).includes("tools: []"));
          console.log(JSON.stringify({event:"init",conversation_id:"c",init:{model:option("--model"),agent,tools:[]}}));
          console.log(JSON.stringify({event:"result",result:{conversation_id:"c",num_turns:1,status:"SUCCESS",response:input.transcript}}));
          break;
      }
      assert.deepEqual(input.hints, ${JSON.stringify(hints)});
    `);
    expect(await cleanupTranscript(transcript, { kind, binary: path }, options)).toBe(transcript);
  }
});

test("a failed, empty, or incomplete cleaner cannot supply a draft", async () => {
  for (const [kind, body] of [
    ["command", "console.log(' ');"],
    ["command", "console.error('private dictation'); process.exit(3);"],
    ["codex", "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'partial'}}));"],
    ["codex", `for (const e of [
      {type:"item.completed",item:{type:"command_execution",text:"tool text"}},
      {type:"item.completed",item:{type:"agent_message",text:"draft"}},
      {type:"turn.completed"},
    ]) console.log(JSON.stringify(e));`],
    ["agy", `for (const e of [
      {event:"init",conversation_id:"c",init:{agent:"ein-voice-cleanup",model:"gemini-4-hydrogen-low",tools:[]}},
      {event:"step_update",step_update:{conversation_id:"c",step_type:"tool",tool_name:"send_message"}},
      {event:"result",result:{conversation_id:"c",num_turns:1,status:"SUCCESS",response:"draft"}},
    ]) console.log(JSON.stringify(e));`],
    ["agy", "console.log(JSON.stringify({event:'result',result:{status:'FAILED',response:'partial'}}));"],
  ] as const) {
    const binary = program(body);
    const config: CleanupConfig = kind === "command" ? { kind, argv: [binary], input: "transcript" } : { kind, binary };
    await expect(cleanupTranscript(transcript, config, options)).rejects.toThrow();
  }
});

test("disabled cleanup preserves raw dictation and missing executables fail preflight", async () => {
  expect(await cleanupTranscript(transcript, { kind: "none" }, options)).toBe(transcript);
  const file = join(directory, "voice.json");
  const missing = join(directory, "missing");
  writeFileSync(file, JSON.stringify({ stt: { kind: "command", argv: [process.execPath] },
    cleanup: { kind: "codex", binary: missing }, herdr: { binary: process.execPath }, recording: { binary: process.execPath } }));
  const cli = join(import.meta.dir, "../examples/herdr-voice/voice.ts");
  const result = Bun.spawnSync([process.execPath, cli, "doctor", "--config", file]);
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString()).toContain(missing);
});

test("Antigravity produces dictation using explicit model and effort overrides", async () => {
  const binary = program(`
    const args = process.argv.slice(2), flag = key => args[args.indexOf(key) + 1];
    assert.equal(flag("--model"), "custom-gemini");
    assert.equal(flag("--effort"), "high");
    console.log(JSON.stringify({event:"init",conversation_id:"c",init:{agent:flag("--agent"),model:flag("--model"),tools:["ask_permission"]}}));
    console.log(JSON.stringify({event:"result",result:{conversation_id:"c",num_turns:1,status:"SUCCESS",response:"custom result"}}));
  `);
  const config: CleanupConfig = { kind: "agy", binary, model: "custom-gemini", effort: "high" };
  expect(await cleanupTranscript(transcript, config, options)).toBe("custom result");
});
