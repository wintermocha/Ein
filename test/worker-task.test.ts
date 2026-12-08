import { expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silenceReporter } from "../src/orchestrator/worker-task";

const cli = join(import.meta.dir, "../src/cli.ts");

test("the silence reporter warns once per silent period and re-arms only on progress", () => {
  jest.useFakeTimers();
  try {
    let warnings = 0;
    const silence = silenceReporter(100, () => warnings++);
    jest.advanceTimersByTime(99);
    silence.progress();
    jest.advanceTimersByTime(99);
    expect(warnings).toBe(0);
    jest.advanceTimersByTime(1);
    expect(warnings).toBe(1);
    jest.advanceTimersByTime(10_000);
    expect(warnings).toBe(1);
    silence.progress();
    jest.advanceTimersByTime(100);
    expect(warnings).toBe(2);
    silence.progress();
    silence.stop();
    jest.advanceTimersByTime(10_000);
    expect(warnings).toBe(2);
  } finally { jest.useRealTimers(); }
});

test("folder opt-in gates one-shot workers, preserves literal task input, and returns the final answer", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-task-")));
  const folder = join(root, "project");
  const sibling = join(root, "sibling");
  const alias = join(root, "alias");
  const bin = join(root, "bin");
  for (const directory of [folder, sibling, bin]) mkdirSync(directory);
  symlinkSync(folder, alias);
  const env = { PATH: bin, EIN_HOME: join(root, "ein"), HOME: root,
    EIN_CONFIG: join(root, "absent-config"), EIN_BOT_TOKEN: "bot", HOGU_APP_TOKEN: "app",
    SLACK_BOT_TOKEN: "slack", EIN_SNIFFER_TOKEN_FILE: "parent", EIN_SNIFFER_EXPECT_PROJECT: "wrong",
    CLAUDECODE: "1", CODEX_THREAD_ID: "parent", EIN_AGENT_SESSION: "parent",
    CODEX_API_KEY: "fixture", CODEX_CA_CERTIFICATE: "fixture.pem" };
  async function run(cwd: string, args: string[], input = "") {
    const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      cwd, env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  }
  try {
    expect((await run(folder, ["task", "work"])).code).toBe(1);
    expect((await run(folder, ["orchestration", "enable"])).out).toContain("enabled codex\n");
    expect((await run(alias, ["orchestration", "status"])).out).toContain("enabled codex\n");
    expect((await run(sibling, ["orchestration", "status"])).out).toBe("disabled\n");
    expect((await run(folder, ["task", "work"])).err).toContain("Missing executable on PATH: codex");
    writeFileSync(env.EIN_CONFIG, JSON.stringify({ models: { codex: "fixture-codex", claude: "fixture-claude", omo: "fixture-omo" } }));
    const task = "-o /tmp/unwanted\n$(touch SHOULD_NOT_EXIST) 'task'";
    const principles = await Bun.file(join(import.meta.dir, "../docs/AGENT-PRINCIPLES.md")).text();
    for (const runner of ["codex", "claude", "omo"]) {
      const fixture = `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log('[{"name":"fixture","enabled":true}]'); process.exit(0); }
const input = await Bun.stdin.text();
const env = process.env;
if (["SLACK_BOT_TOKEN", "EIN_BOT_TOKEN", "HOGU_APP_TOKEN", "CODEX_THREAD_ID", "EIN_AGENT_SESSION", "CLAUDECODE", "EIN_SNIFFER_TOKEN_FILE", "EIN_SNIFFER_EXPECT_PROJECT"].some(key => key in env)
    || env.EIN_SNIFFER_DELEGATION !== "none" || env.CODEX_API_KEY !== "fixture" || env.CODEX_CA_CERTIFICATE !== "fixture.pem") process.exit(11);
const args = process.argv.slice(2);
const instructions = ${JSON.stringify(runner)} === "codex" ? args.at(-1) : args[args.indexOf("--append-system-prompt") + 1];
if (instructions !== ${JSON.stringify(principles)}) process.exit(15);
if (!args.includes(${JSON.stringify("fixture-" + runner)})) process.exit(13);
if (${JSON.stringify(runner)} === "codex" && !args.includes('mcp_servers={"fixture"={enabled=false}}')) process.exit(14);
if (args.includes(input) || !args.includes(${JSON.stringify({codex:"--ephemeral",claude:"--no-session-persistence",omo:"--no-session"}[runner])})) process.exit(12);
if (input === "fail") { console.log("partial"); process.exit(7); }
if (input === "partial") { console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"still working"}})); process.exit(0); }
const answer = process.cwd() + "\\n" + input;
switch (${JSON.stringify(runner)}) {
  case "codex":
    for (const text of ["working", answer]) console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text}}));
    console.log(JSON.stringify({type:"turn.completed"}));
    break;
  case "claude": console.log(answer); break;
  case "omo":
    for (const [text,stopReason] of [["working","toolUse"],[answer,"stop"]])
      console.log(JSON.stringify({type:"message_end",message:{ role:"assistant",stopReason,content:[{type:"text",text}]}}));
}
`;
      writeFileSync(join(bin, runner), fixture, { mode: 0o700 });
      expect((await run(folder, ["orchestration", "enable", runner])).code).toBe(0);
      const result = runner === "omo" ? await run(alias, ["task"], task) : await run(alias, ["task", task]);
      expect(result).toEqual({ code: 0, out: folder + "\n" + task + "\n", err: "" });
      if (runner === "codex") expect(await run(alias, ["--debug", "task", "--debug"])).toEqual({
        code: 0, out: folder + "\n--debug\n", err: "",
      });
      if (runner === "codex") {
        const truncated = await run(folder, ["task", "partial"]);
        expect(truncated).toEqual({ code: 1, out: "", err: "Ein: codex returned no final reply.\n" });
      }
      const failed = await run(folder, ["task", "fail"]);
      expect(failed.code).toBe(1);
      expect(failed.out).toBe("");
    }
    writeFileSync(join(bin, "omo"), "#!/nonexistent/worker-interpreter\n");
    const broken = await run(folder, ["task", "work"]);
    expect(broken.code).toBe(1);
    expect(broken.out).toBe("");
    expect((await run(alias, ["orchestration", "disable"])).code).toBe(0);
    expect((await run(folder, ["task", "work"])).err).toContain("ein orchestration enable");
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 20_000);

test.each([["interrupt", "claude"], ["deadline", "claude"], ["deadline", "omo"]] as const)(
  "%s terminates the %s worker and discards partial output", async (mode, runner) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-task-cancel-")));
  const env = { PATH: root, HOME: root, EIN_HOME: join(root, "ein"), EIN_CONFIG: join(root, "absent"),
    ...(mode === "deadline" ? { EIN_TASK_TIMEOUT_MS: "2000", EIN_TASK_SILENCE_MS: "100" } : {}) };
  try {
    writeFileSync(join(root, runner), `#!${process.execPath}
process.on("SIGTERM", () => { if (${mode === "interrupt"}) process.exit(42); });
console.error("READY",process.pid);
const partial = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "unfinished work" }] };
console.log(${runner === "claude"} ? "unfinished work" : JSON.stringify({ type: "message_end", message: partial }));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const setup = Bun.spawnSync([process.execPath, cli, "orchestration", "enable", runner], { cwd: root, env });
    expect(setup.exitCode).toBe(0);
    const proc = Bun.spawn([process.execPath, cli, "task", "wait"], {
      cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    let err = "";
    let interrupted = false;
    const reader = proc.stderr.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      err += chunk.value;
      if (mode === "interrupt" && !interrupted && /READY \d+\n/.test(err)) {
        interrupted = true;
        proc.kill("SIGINT");
      }
    }
    expect(await proc.exited).toBe(1);
    const pid = Number(/READY (\d+)/.exec(err)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(await new Response(proc.stdout).text()).toBe("");
    expect(() => process.kill(pid, 0)).toThrow();
    if (mode === "deadline") {
      if (runner === "claude") expect(err.match(/intermediate progress unavailable/g)).toHaveLength(1);
      expect(err).toContain("EIN_TASK_TIMEOUT_MS");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test.each(["codex", "omo"] as const)("%s reports each silent period once and returns a late final answer", async runner => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-task-progress-")));
  const env = { PATH: root, HOME: root, EIN_HOME: join(root, "ein"), EIN_CONFIG: join(root, "absent"),
    EIN_TASK_SILENCE_MS: "100", EIN_TASK_TIMEOUT_MS: "30000" };
  const ack = join(root, "warning-seen-");
  try {
    const event = runner === "codex" ? "item.updated" : "message_update";
    writeFileSync(join(root, runner), `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
await Bun.stdin.text();
const emit = value => console.log(JSON.stringify(value));
for (let i = 0; i < 2; i++) {
  emit({ type: ${JSON.stringify(event)} });
  while (!(await Bun.file(${JSON.stringify(ack)} + i).exists())) await Bun.sleep(5);
}
if (${runner === "codex"}) {
  emit({ type: "item.completed", item: { type: "agent_message", text: "finished" } });
  emit({ type: "turn.completed" });
} else {
  emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "finished" }] } });
}
`, { mode: 0o700 });
    const setup = Bun.spawnSync([process.execPath, cli, "orchestration", "enable", runner], { cwd: root, env });
    expect(setup.exitCode).toBe(0);
    const proc = Bun.spawn([process.execPath, cli, "task", "finish after a pause"], {
      cwd: root, env, stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    // The worker stays silent until the test has seen the warning for that period, so the count cannot depend on scheduling.
    let err = "";
    let warnings = 0;
    const reader = proc.stderr.pipeThrough(new TextDecoderStream()).getReader();
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      err += chunk.value;
      const seen = err.slice(0, err.lastIndexOf("\n") + 1).split("\n").filter(line => line.includes(event)).length;
      for (; warnings < seen; warnings++) writeFileSync(ack + warnings, "");
    }
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe("finished\n");
    expect(warnings).toBe(2);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
