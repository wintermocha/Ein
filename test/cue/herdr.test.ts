import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureHerdrTarget, createHerdrPaneEditor, deliverHerdrText, prepareHerdrText } from "../../src/cue/herdr";

const fixtureProgram = `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const cfg = JSON.parse(readFileSync(process.env.VOICE_HERDR_FIXTURE, "utf8"));
appendFileSync(process.env.VOICE_HERDR_LOG, JSON.stringify({args, socket: process.env.HERDR_SOCKET_PATH,
  session: process.env.HERDR_SESSION, delegation: process.env.EIN_SNIFFER_DELEGATION,
  inheritedMemory: process.env.EIN_SNIFFER_RUN_ID, token: process.env.EIN_APP_TOKEN}) + "\\n");
const offset = args[0] === "--session" ? 2 : 0;
const cmd = args.slice(offset);
const stateFile = process.env.VOICE_PANE_STATE;
if (stateFile) {
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const save = () => writeFileSync(stateFile, JSON.stringify(state));
  // An empty composer shows the agent's placeholder dimmed, as Codex and Claude do.
  const right = !state.left && state.placeholder ? "\\x1b[0;2m" + state.placeholder + "\\x1b[0m" : state.right;
  const row = "› " + state.left + right;
  if (cmd[0] === "terminal" && cmd[2] === "observe") {
    const cols = 3 + Bun.stringWidth(state.left);
    const at = state.row ?? 2;
    const below = state.next ? "\\x1b[" + (at + 1) + ";1H" + state.next : "";
    const ansi = "\\x1b[" + at + ";1H" + row + below + "\\x1b[" + at + ";" + cols + "H\\x1b[?25h\\x1b[?2026l";
    console.log(JSON.stringify({type:"terminal.frame",full:true,encoding:"ansi",width:100,height:4,bytes:Buffer.from(ansi).toString("base64")}));
    process.exit(0);
  }
  if (cmd[1] === "read") {
    console.log("private shell history\\nOpenAI Codex\\nUser requested QuartzRiver\\n"+row);
    process.exit(0);
  }
  if (cmd[1] === "send-text") {
    const edit = cmd[3];
    const count = edit.match(/^\\x7f*/u)[0].length;
    state.left = Array.from(state.left).slice(0, Math.max(0, Array.from(state.left).length-count)).join("")
      + edit.slice(count).replace(/^\\x1b\\[200~/u,"").replace(/\\x1b\\[201~$/u,"");
    if (cfg.typeAfterWrite) state.right = cfg.typeAfterWrite + state.right;
    if (cfg.typeBelowAfterWrite) state.next = cfg.typeBelowAfterWrite;
    save();
    process.exit(cfg.failWrite ? 4 : 0);
  }
  if (cmd[1] === "prompt") {
    state.submitted = state.left + cmd[3] + state.right;
    save(); process.exit(0);
  }
}
if (cfg.error) { console.log(JSON.stringify({error: {code: "agent_not_found", message: "private prompt"}})); process.exit(0); }
if (cmd[0] === "agent" && cmd[1] === "get" && cmd.length === 3) {
  console.log(JSON.stringify({result: {agent: cfg.agent}}));
} else if (cmd[0] === "pane" && cmd[1] === "process-info" && cmd[2] === "--pane" && cmd.length === 4) {
  console.log(JSON.stringify({result: {process_info: cfg.process}}));
} else if (((cmd[0] === "pane" && cmd[1] === "send-text") || (cmd[0] === "agent" && cmd[1] === "prompt")) && cmd.length === 4) {
  if (cmd[3].startsWith("-")) process.exit(3);
  appendFileSync(process.env.VOICE_HERDR_WRITES, JSON.stringify(cmd) + "\\n");
  if (cfg.failWrite) process.exit(4);
  if (cmd[0] === "agent") console.log(JSON.stringify({result: {agent: cfg.agent}}));
} else process.exit(2);
`;

let folder: string;
let executable: string;
let configFile: string;
let logFile: string;
let writesFile: string;
let env: NodeJS.ProcessEnv;
let config: {
  agent: Record<string, unknown>;
  process: Record<string, unknown>;
  error?: boolean;
  failWrite?: boolean;
  typeAfterWrite?: string;
  typeBelowAfterWrite?: string;
};

function configure() { writeFileSync(configFile, JSON.stringify(config)); }
function entries(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}
function writes(): string[][] { return entries(writesFile) as unknown as string[][]; }

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "ein-herdr-voice-"));
  executable = join(folder, "herdr fixture");
  configFile = join(folder, "fixture.json");
  logFile = join(folder, "argv.jsonl");
  writesFile = join(folder, "writes.jsonl");
  writeFileSync(executable, fixtureProgram, { mode: 0o700 });
  env = { ...process.env, VOICE_HERDR_FIXTURE: configFile, VOICE_HERDR_LOG: logFile,
    VOICE_HERDR_WRITES: writesFile, HERDR_BIN_PATH: executable, HERDR_SOCKET_PATH: "/original/socket",
    HERDR_SESSION: "original", HERDR_PANE_ID: "w9:p9", EIN_SNIFFER_RUN_ID: "not-inherited",
    EIN_APP_TOKEN: "not-inherited" };
  config = {
    agent: { pane_id: "w1:p2", terminal_id: "terminal-1", agent: "codex", name: "ein",
      agent_status: "idle", agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "native-1" } },
    process: { pane_id: "w1:p2", shell_pid: 100, foreground_process_group_id: 200,
      foreground_processes: [{ pid: 200, name: "codex", argv0: "/bin/codex", argv: ["/bin/codex", "--model", "fixture"] }] },
  };
  configure();
});

afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

test("literal argv preserves Korean/quotes/shell syntax and never emits draft Enter or focus", async () => {
  const target = await captureHerdrTarget({ target: "ein", env });
  const marker = join(folder, "must-not-exist");
  const text = `한글 'quoted' \\ literal $(touch ${marker}) \`touch ${marker}\`\nsecond\r\nthird\tlast`;
  const preview = prepareHerdrText(text, "draft");
  expect(preview.normalized).toBe(true);
  expect(preview.text).not.toMatch(/[\r\n\t\x1b]/u);
  expect(await deliverHerdrText(target, preview.text)).toEqual({ text: preview.text, normalized: false });
  expect(writes()).toEqual([["pane", "send-text", "w1:p2", preview.text]]);
  expect(existsSync(marker)).toBe(false);
  const commands = entries(logFile).map(entry => entry.args as string[]);
  expect(commands).toEqual([
    ["agent", "get", "ein"], ["pane", "process-info", "--pane", "w1:p2"],
    ["agent", "get", "w1:p2"], ["pane", "process-info", "--pane", "w1:p2"],
    ["pane", "send-text", "w1:p2", preview.text],
  ]);
});

test.each(["--wait", "-h", "--", "--session=another"]) ("prefixes flag-shaped text in the displayed preview: %s", async text => {
  const target = await captureHerdrTarget({ target: "w1:p2", executable, env });
  const preview = prepareHerdrText(text);
  expect(preview.text).toBe(` ${text}`);
  expect(prepareHerdrText(preview.text)).toEqual({ text: preview.text, normalized: false });
  await deliverHerdrText(target, preview.text);
  expect(writes()[0]).toEqual(["pane", "send-text", "w1:p2", preview.text]);
});

test("submit is one agent prompt call, preserving LF without a separate Enter command", async () => {
  const target = await captureHerdrTarget({ target: "ein", env });
  const prepared = prepareHerdrText("첫 줄\r\n둘째 줄\t내용", "submit");
  await deliverHerdrText(target, prepared.text, "submit");
  expect(writes()).toEqual([["agent", "prompt", "w1:p2", "첫 줄\n둘째 줄 내용"]]);
});

test("captures original routing and target, strips memory credentials, ignores later focus/env changes", async () => {
  const target = await captureHerdrTarget({ target: "ein", env });
  env.HERDR_SOCKET_PATH = "/different/socket";
  env.HERDR_SESSION = "different";
  env.HERDR_PANE_ID = "w99:p99";
  config.agent.focused = false;
  config.agent.agent_status = "done";
  config.agent.name = "renamed";
  configure();
  await deliverHerdrText(target, "원래 대상");
  expect(writes()[0]?.[2]).toBe("w1:p2");
  for (const entry of entries(logFile)) {
    expect(entry.socket).toBe("/original/socket");
    expect(entry.session).toBe("original");
    expect(entry.delegation).toBe("none");
    expect(entry.inheritedMemory).toBeUndefined();
    expect(entry.token).toBeUndefined();
  }
});

test("explicit named session overrides inherited socket and is present on every CLI call", async () => {
  const target = await captureHerdrTarget({ target: "ein", session: "voice-session", env });
  await deliverHerdrText(target, "한 문장");
  for (const entry of entries(logFile)) {
    expect((entry.args as string[]).slice(0, 2)).toEqual(["--session", "voice-session"]);
    expect(entry.socket).toBeUndefined();
    expect(entry.session).toBe("voice-session");
  }
});

test.each(["\x00", "\x03", "\x08", "\x1b[201~", "\x7f", "\u0085", "\ud800"])(
  "rejects terminal controls and ill-formed Unicode before any CLI call: %j", async control => {
    expect(() => prepareHerdrText(`hello${control}world`)).toThrow();
    expect(existsSync(logFile)).toBe(false);
  },
);

test("handles Unicode line breaks in draft and bounds text before transport", () => {
  expect(prepareHerdrText("하나\u2028둘\u2029셋").text).toBe("하나 둘 셋");
  expect(() => prepareHerdrText(" \t\n ")).toThrow();
  expect(() => prepareHerdrText("가".repeat(6000))).toThrow();
  expect(() => prepareHerdrText("-".repeat(16 * 1024))).toThrow();
  expect(() => prepareHerdrText("x", "other" as "draft")).toThrow();
});

test.each(["", "--current", "w1:p2\n", "$(pane)"])("requires a safe explicit target: %j", async target => {
  await expect(captureHerdrTarget({ target, env })).rejects.toThrow();
  expect(existsSync(logFile)).toBe(false);
});

test.each(["working", "blocked", "unknown"])("rejects non-ready target state %s", async status => {
  config.agent.agent_status = status;
  configure();
  await expect(captureHerdrTarget({ target: "ein", env })).rejects.toThrow("idle/done");
  expect(writes()).toEqual([]);
});

test.each([undefined, "omo", "bash", "custom-agent"])("rejects unregistered or observer kind %j", async agent => {
  config.agent.agent = agent;
  configure();
  await expect(captureHerdrTarget({ target: "ein", env })).rejects.toThrow("interactive");
  expect(writes()).toEqual([]);
});

test("rejects an OMO bridge even when stale registration says Codex", async () => {
  config.process.foreground_processes = [{ pid: 200, name: "bun", argv0: "/bin/bun",
    argv: ["bun", "/path/herdr-omo.ts"] }];
  configure();
  await expect(captureHerdrTarget({ target: "ein", env })).rejects.toThrow("OMO");
});

test.each([
  ["bash", ["bash", "-c", "codex"]],
  ["codex", ["codex", "exec", "do something"]],
  ["codex", ["codex", "app-server", "--stdio"]],
  ["codex", ["codex", "--no-daemon", "-c", "model=fixture", "app-server", "--stdio"]],
  ["codex", ["codex", "--mode", "rpc"]],
])("rejects shells and headless process %j", async (name, argv) => {
  config.process.foreground_processes = [{ pid: 200, name, argv0: name, argv }];
  configure();
  await expect(captureHerdrTarget({ target: "ein", env })).rejects.toThrow();
});

test("supports a recognized Node CLI script without requiring managed interactive_ready", async () => {
  config.agent.agent = "claude";
  delete config.agent.agent_session;
  config.process.foreground_processes = [{ pid: 200, name: "node", argv0: "/bin/node",
    argv: ["/bin/node", "/lib/node_modules/@anthropic-ai/claude-code/cli.js"] }];
  configure();
  const target = await captureHerdrTarget({ target: "w1:p2", env });
  expect(target.agent).toBe("claude");
  await deliverHerdrText(target, "native input");
  expect(writes()).toHaveLength(1);
});

test("accepts native Codex profile selection and a Node-wrapped Codex entrypoint", async () => {
  config.process.foreground_processes = [{ pid: 200, name: "node", argv: ["/bin/node",
    "/lib/node_modules/@openai/codex/bin/codex.js", "-p", "ein"] }];
  configure();
  const target = await captureHerdrTarget({ target: "ein", env });
  await deliverHerdrText(target, "profile input");
  expect(writes()).toHaveLength(1);
});

test.each(["pane", "terminal", "native-session", "process", "foreground", "kind"])(
  "revalidates captured %s identity and refuses changed target", async kind => {
    const target = await captureHerdrTarget({ target: "ein", env });
    if (kind === "pane") config.agent.pane_id = "w2:p3";
    if (kind === "terminal") config.agent.terminal_id = "replacement";
    if (kind === "native-session") config.agent.agent_session = { source: "herdr:codex", agent: "codex", kind: "id", value: "native-2" };
    if (kind === "process") config.process.foreground_processes = [{ pid: 201, name: "codex", argv0: "/bin/codex", argv: ["/bin/codex"] }];
    if (kind === "foreground") config.process.foreground_process_group_id = 201;
    if (kind === "kind") config.agent.agent = "claude";
    configure();
    await expect(deliverHerdrText(target, "must not reach pane")).rejects.toThrow();
    expect(writes()).toEqual([]);
  },
);

test("failed write is never retried using the same target binding", async () => {
  const target = await captureHerdrTarget({ target: "ein", env });
  config.failWrite = true;
  configure();
  await expect(deliverHerdrText(target, "possibly received")).rejects.toThrow();
  await expect(deliverHerdrText(target, "possibly received")).rejects.toThrow("이미 전달");
  expect(writes()).toHaveLength(1);
});

test("concurrent delivery cannot duplicate the single write attempt", async () => {
  const target = await captureHerdrTarget({ target: "ein", env });
  const results = await Promise.allSettled([
    deliverHerdrText(target, "one attempt"), deliverHerdrText(target, "one attempt"),
  ]);
  expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(writes()).toHaveLength(1);
});

test("reports a bounded Herdr error code without including server message", async () => {
  config.error = true;
  configure();
  await expect(captureHerdrTarget({ target: "ein", env })).rejects.toThrow("agent_not_found");
  try { await captureHerdrTarget({ target: "ein", env }); }
  catch (error) { expect(String(error)).not.toContain("private prompt"); }
});

function paneState() {
  const path = join(folder, "pane.json");
  env.VOICE_PANE_STATE = path;
  const save = (left: string, right: string, next?: string, extra: { row?: number; placeholder?: string } = {}) =>
    writeFileSync(path, JSON.stringify({ left, right, next, ...extra }));
  save("앞 ", " 뒤");
  return { save, read: () => JSON.parse(readFileSync(path, "utf8")) };
}

test("replaces, cancels and submits only the dictated span in an existing composer", async () => {
  const pane = paneState();
  const open = async () => createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  const first = await open();
  expect(first.context).toContain("QuartzRiver");
  expect(first.context).not.toContain("private shell history");
  await first.update("기초");
  expect(pane.read()).toEqual({ left: "앞 기초", right: " 뒤" });
  await first.update("기본");
  expect(pane.read()).toEqual({ left: "앞 기본", right: " 뒤" });
  await first.cancel();
  await first.cancel();
  expect(pane.read()).toEqual({ left: "앞 ", right: " 뒤" });
  const second = await open();
  await second.update("기본");
  await second.commit("최종\n내용", "submit");
  expect(pane.read().submitted).toBe("앞 최종\n내용 뒤");
});

test("a cursor move or uncertain write seals the editor, including cleanup", async () => {
  const pane = paneState();
  const open = async () => createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  const editor = await open();
  await editor.update("임시");
  pane.save("앞 임", "시 뒤");
  await expect(editor.commit("수정", "draft")).rejects.toThrow();
  await editor.cancel();
  expect(pane.read()).toEqual({ left: "앞 임", right: "시 뒤" });
  const next = await open();
  config.failWrite = true; configure();
  await expect(next.update("한번")).rejects.toThrow();
  await next.cancel();
  expect(pane.read()).toEqual({ left: "앞 임한번", right: "시 뒤" });
});

test("input typed right after an insertion seals the editor even when the original right side was empty", async () => {
  const pane = paneState();
  pane.save("앞 ", "");
  const editor = await createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  // The user types before Cue reads its first frame, leaving the cursor at the end of the insertion.
  config.typeAfterWrite = "추가"; configure();
  await expect(editor.update("임시")).rejects.toThrow();
  delete config.typeAfterWrite; configure();
  await expect(editor.commit("수정", "submit")).rejects.toThrow();
  await editor.cancel();
  expect(pane.read()).toEqual({ left: "앞 임시", right: "추가" });
});

test("input that wraps past the original right side seals the editor and is never submitted", async () => {
  const pane = paneState();
  const open = async () => createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  // The user's text continues on the next row while the cursor stays at the end of Cue's insertion.
  const first = await open();
  config.typeBelowAfterWrite = "추가"; configure();
  await expect(first.update("기초")).rejects.toThrow();
  delete config.typeBelowAfterWrite; configure();
  await expect(first.commit("기초", "submit")).rejects.toThrow();
  await first.cancel();
  expect(pane.read()).toEqual({ left: "앞 기초", right: " 뒤", next: "추가" });

  // Text typed below a confirmed insertion stops the next edit before it writes.
  pane.save("앞 ", " 뒤");
  const second = await open();
  await second.update("기초");
  pane.save("앞 기초", " 뒤", "추가");
  await expect(second.update("기본")).rejects.toThrow();
  await second.cancel();
  expect(pane.read()).toEqual({ left: "앞 기초", right: " 뒤", next: "추가" });
});

test("a composer whose closing row is not visible is never written or submitted", async () => {
  const pane = paneState();
  const open = async () => createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  // The composer sits on the frame's last row, so nothing visibly closes it.
  pane.save("앞 ", " 뒤", undefined, { row: 4 });
  const edited = await open();
  await expect(edited.update("기초")).rejects.toThrow();
  await expect(edited.commit("기초", "submit")).rejects.toThrow();
  await edited.cancel();
  const submitted = await open();
  await expect(submitted.commit("기초", "submit")).rejects.toThrow();
  await expect(submitted.commit("기초", "submit")).rejects.toThrow();
  expect(pane.read()).toEqual({ left: "앞 ", right: " 뒤", row: 4 });
});

test("a dim placeholder counts as an empty right side, while typed text after the insertion does not", async () => {
  const pane = paneState();
  const open = async () => createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  const placeholder = { placeholder: "Ask anything" };
  pane.save("", "", undefined, placeholder);
  const editor = await open();
  await editor.update("기초");
  await editor.update("기본");
  expect(pane.read()).toEqual({ left: "기본", right: "", ...placeholder });
  await editor.cancel();
  expect(pane.read()).toEqual({ left: "", right: "", ...placeholder });

  const typed = await open();
  config.typeAfterWrite = "추가"; configure();
  await expect(typed.update("임시")).rejects.toThrow();
  delete config.typeAfterWrite; configure();
  await expect(typed.commit("임시", "submit")).rejects.toThrow();
  await typed.cancel();
  expect(pane.read()).toEqual({ left: "임시", right: "추가", ...placeholder });
});

test("a replacement agent never receives a later edit or cancellation", async () => {
  const pane = paneState();
  const editor = await createHerdrPaneEditor(await captureHerdrTarget({ target: "ein", env }));
  await editor.update("현재");
  config.agent.terminal_id = "replacement-terminal";
  configure();
  await expect(editor.update("다른 단어")).rejects.toThrow();
  await editor.cancel();
  expect(pane.read()).toEqual({ left: "앞 현재", right: " 뒤" });
});
