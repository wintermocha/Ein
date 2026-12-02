import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { z } from "zod";
import { installFixtureHerdr } from "./fixtures/attached-herdr";

const cli = join(import.meta.dir, "../src/cli.ts");
const wire = join(import.meta.dir, "fixtures/attached-slack.ts");
const input = z.object({ channel: z.string(), thread: z.string(), message: z.string() });

function readTurn(prompt: string) {
  const receipt = prompt.match(/\bslack reply ([\w-]+) --stdin/u)?.[1];
  const frame = prompt.split("\n").find(line => line.startsWith("Slack input: "));
  if (!frame || !receipt) throw new Error("The agent did not receive a Slack turn and reply command: " + prompt);
  return { receipt, ...input.parse(JSON.parse(frame.slice("Slack input: ".length))) };
}

function sessionFixture(rootText = "<@UBOT> Stand by for the inventory.", agentEnv: NodeJS.ProcessEnv = {}) {
  const folder = realpathSync(mkdtempSync("/tmp/ein-attached-cli-"));
  const bin = join(folder, "bin");
  const env = { PATH: bin, HOME: folder, EIN_HOME: join(folder, ".ein"), EIN_CONFIG: join(folder, "config 'copy'.json"),
    EIN_SNIFFER_DELEGATION: "none" };
  async function run(args: string[], stdin = "") {
    const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      cwd: folder, env: { ...env, ...agentEnv }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: 4000, killSignal: "SIGKILL",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  }
  async function success(args: string[], stdin?: string) {
    const result = await run(args, stdin);
    expect(result.code, result.err).toBe(0);
    return result.out;
  }

  function connect(target = ["--session", "lead"], expectedPosts = 3, parallel = false) {
    const ready = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    const posts: unknown[] = [];
    const acks: string[] = [];
    const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", wire, cli, "slack", "connect", ...target], {
      cwd: folder, env: { ...env, FIXTURE: folder, FIXTURE_ROOT_TEXT: rootText, FIXTURE_PARALLEL: parallel ? "1" : "",
        EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
      stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 12000, killSignal: "SIGKILL",
      ipc(message: unknown) {
        if (typeof message === "string") {
          acks.push(message);
          if (message === "root") ready.resolve();
        } else {
          posts.push(message);
          if (posts.length === expectedPosts) complete.resolve();
        }
      },
    });
    const diagnostics = new Response(child.stderr).text();
    const until = (event: Promise<void>) => Promise.race([event, child.exited.then(async code => {
      throw new Error(`Receiver exited (${code}): ${await diagnostics}`);
    })]);
    return { child, posts, acks, ready: () => until(ready.promise), complete: () => until(complete.promise) };
  }

  mkdirSync(bin);
  writeFileSync(env.EIN_CONFIG, JSON.stringify({ team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
    watchChannels: ["CPROJECT"], otherUserReplyRate: { CPROJECT: 1 }, stateFile: "state.sqlite" }));
  return { folder, bin, run, success, connect, configFile: env.EIN_CONFIG };
}

test("an attached lead recovers a Slack turn and delegates a follow-up in the same thread only while enabled", async () => {
  const { folder, bin, run, success, connect } = sessionFixture();
  const next = () => success(["slack", "next", "--session", "lead"]);
  const reply = (receipt: string, text: string) => success(["slack", "reply", receipt, "--stdin"], text);
  let receiver: ReturnType<typeof connect> | undefined;
  try {
    writeFileSync(join(folder, "inventory.txt"), "ready\nwaiting\nready\n");
    writeFileSync(join(bin, "codex"), `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
if (!process.argv.includes("exec") || (await Bun.stdin.text()) !== "Count ready items") process.exit(9);
const lines = (await Bun.file("inventory.txt").text()).split("\\n");
const text = "Ready items: " + lines.filter(line => line === "ready").length;
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
console.log(JSON.stringify({ type: "turn.completed" }));
`, { mode: 0o700 });

    receiver = connect();
    await receiver.ready();
    expect((await run(["slack", "next", "--session", "another-lead"])).code).toBe(1);
    const first = readTurn(await next());
    expect(first.message).toBe("<@UBOT> Stand by for the inventory.");
    expect(receiver.acks).toEqual(["outsider", "root"]);
    receiver.child.kill("SIGKILL");
    await receiver.child.exited;

    receiver = connect();
    await receiver.ready();
    const recovered = await next();
    expect(readTurn(recovered)).toEqual(first);
    expect(recovered).not.toMatch(/\btask ["']/u);
    const confirmation = "Standing by.\n목록을 확인하겠습니다.";
    await reply(first.receipt, confirmation);
    await reply(first.receipt, confirmation);

    await success(["orchestration", "enable", "codex"]);
    const second = await next();
    expect(second).toMatch(/\btask ["']/u);
    const work = readTurn(second);
    expect(work.message).toBe("Count ready items");
    const answer = await success(["task", work.message]);
    await reply(work.receipt, answer);

    await success(["orchestration", "disable"]);
    const third = await next();
    expect(third).not.toMatch(/\btask ["']/u);
    const last = readTurn(third);
    expect(last.message).toBe("Confirm the handoff");
    expect((await run(["task", last.message])).code).toBe(1);
    await reply(last.receipt, "Handoff confirmed.");
    await receiver.complete();
    expect(receiver.posts).toEqual([confirmation, "Ready items: 2", "Handoff confirmed."].map(text =>
      ({ channel: "CPROJECT", thread: "1810000000.000001", text })));
    expect(receiver.acks).toEqual(["outsider", "root", "followup-1", "followup-2"]);
    receiver.child.kill("SIGTERM");
    expect(await receiver.child.exited).toBe(0);
  } finally {
    if (receiver && receiver.child.exitCode === null) receiver.child.kill("SIGKILL");
    await receiver?.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 24000);

test.each(["checks", "default verifier", "configured verifier", "Claude main", "OMO main", "detected Claude"])("delegate frees the lead and delivers after rework: %s", async mode => {
  const detected = mode === "detected Claude";
  const { folder, bin, run, success, connect, configFile } = sessionFixture(undefined, detected ? { CLAUDE_CODE_SESSION_ID: "lead" } : {});
  const checks = mode === "checks";
  const main = mode === "Claude main" ? ["claude", "opus[1m]"] : mode === "OMO main" ? ["omo", "provider/active-model"] : [];
  const expectedRunner = detected ? "claude" : main[0] ?? "codex";
  const expectedModel = detected ? "sonnet" : main[1] ?? (mode === "configured verifier" ? "custom-verifier" : "gpt-6.2-astra");
  const project = join(folder, "project");
  mkdirSync(project);
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.projects = { inventory: { path: project } };
  config.models = { claude: "sonnet" };
  config.taskVerification = { enabled: true, ...(mode === "configured verifier" ? { verifierModel: "custom-verifier" } : {}) };
  writeFileSync(configFile, JSON.stringify(config));
  const fixture = readFileSync(join(import.meta.dir, "fixtures/verification-codex.ts"), "utf8");
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" + fixture, { mode: 0o700 });
  if (expectedRunner !== "codex") writeFileSync(join(bin, expectedRunner), "#!" + process.execPath + "\n" + fixture, { mode: 0o700 });
  const git = (args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
  if (checks) {
    symlinkSync(Bun.which("git")!, join(bin, "git"));
    git(["init", "--quiet"]);
    git(["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "-c", "core.hooksPath=/dev/null",
      "commit", "--no-gpg-sign", "--allow-empty", "-m", "base"]);
  }
  const next = () => success(["slack", "next", "--session", "lead"]);
  const receiver = connect(undefined, 2, true);
  try {
    await receiver.ready();
    const first = readTurn(await next());
    const spec = JSON.stringify({ project: "inventory", goal: "Check inventory", ...(checks ?
      { mode: "write", checks: [{ path: "result.txt", contains: "ready" }] } : { criteria: ["Count ready inventory"] }) });
    const delegate = ["slack", "delegate", first.receipt, "--stdin", ...(main.length ? ["--main-session", ...main] : [])];
    const id = (await success(delegate, spec)).trim();
    expect(id).toMatch(/^[\da-f-]{36}$/u);
    expect((await success(delegate, spec)).trim()).toBe(id);
    expect((await run(["slack", "reply", first.receipt, "stale"])).code).toBe(1);
    const second = readTurn(await next());
    expect(second.message).toContain("Independent request");
    await success(["slack", "reply", second.receipt, "B answered"]);
    writeFileSync(join(folder, "continue"), "");
    await receiver.complete();
    expect(receiver.posts[0]).toEqual({ channel: "CPROJECT", thread: second.thread, text: "B answered" });
    const posted = z.object({ thread: z.string(), text: z.string() }).parse(receiver.posts[1]);
    expect(posted.thread).toBe(first.thread);
    const status = JSON.parse(await success(["slack", "task", "status", id]));
    expect(status.phase).toBe("approved");
    expect(status.attempts.map((a: { outcome: string }) => a.outcome)).toEqual(["rework", "approved"]);
    expect(status.attempts[1].evidence.verifier?.model ?? null).toBe(checks ? null : expectedModel);
    expect(status.attempts[1].evidence.verifier?.runner ?? null).toBe(checks ? null : expectedRunner);
    const calls = readFileSync(join(folder, "calls"), "utf8").trim().split("\n").map(line =>
      z.object({ reviewer: z.boolean(), runner: z.string(), model: z.string(), attempt: z.number() }).parse(JSON.parse(line)));
    expect(calls.filter(c => !c.reviewer).map(c => c.attempt)).toEqual([1, 2]);
    if (checks) {
      expect(calls.some(c => c.reviewer)).toBe(false);
      expect(posted.text).toContain("result.txt · ready 확인");
      expect(posted.text).not.toContain("Unverified worker claim");
      expect(git(["show", "codex/ein-task-" + id + ":result.txt"])).toBe("ready");
      expect(existsSync(join(project, "result.txt"))).toBe(false);
    } else {
      const verifierCalls = calls.filter(c => c.reviewer).map(c => [c.runner, c.model]);
      expect(verifierCalls).toEqual([[expectedRunner, expectedModel], [expectedRunner, expectedModel]]);
      expect(calls.filter(c => !c.reviewer).every(c => c.runner === "codex")).toBe(true);
      expect(posted.text).toBe("Verified project answer");
    }
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 20000);

test("invalid verifier verdict retries verification alone and returns the issue to the lead", async () => {
  const { folder, bin, success, connect, configFile } = sessionFixture();
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  config.taskVerification = { enabled: true, verifierModel: "malformed-verifier" };
  writeFileSync(configFile, JSON.stringify(config));
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" +
    readFileSync(join(import.meta.dir, "fixtures/verification-codex.ts"), "utf8"), { mode: 0o700 });
  writeFileSync(join(folder, "continue"), "");
  const receiver = connect(undefined, 1);
  try {
    await receiver.ready();
    const next = () => success(["slack", "next", "--session", "lead"]);
    const first = readTurn(await next());
    await success(["slack", "delegate", first.receipt, "--stdin"], JSON.stringify({ goal: "Check", criteria: ["matched"] }));
    const escalation = readTurn(await next());
    expect(escalation.receipt).not.toBe(first.receipt);
    expect(escalation.message).toContain("유효한 판정");
    expect(receiver.posts).toEqual([]);
    const calls = readFileSync(join(folder, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line).reviewer);
    expect(calls).toEqual([false, true, true]);
    await success(["slack", "reply", escalation.receipt, "Resolved by lead"]);
    await receiver.complete();
    expect(receiver.posts).toEqual([{ channel: first.channel, thread: first.thread, text: "Resolved by lead" }]);
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("an attached pane receives only the local read command and cannot reopen a completed Slack turn", async () => {
  const text = "<@UBOT> triage PANE_PRIVATE_6231\nReview the notes first.";
  const { folder, bin, run, success, connect } = sessionFixture(text);
  const herdr = Bun.serve({ unix: join(folder, "herdr.sock"), fetch: () => new Response() });
  const delivered = Promise.withResolvers<void>();
  const watcher = watch(folder, (_event, file) => {
    if (file === "delivered") delivered.resolve();
  });
  let receiver: ReturnType<typeof connect> | undefined;
  try {
    installFixtureHerdr(bin);
    receiver = connect(["--pane", "w2:p7"], 1);
    await receiver.ready();
    await Promise.race([delivered.promise, receiver.child.exited.then(code => { throw new Error("No pane notice: " + code); })]);
    const { text: notice } = z.object({ text: z.string() }).parse(JSON.parse(readFileSync(join(folder, "delivered"), "utf8")));
    expect(notice).not.toContain("PANE_PRIVATE_6231");
    expect(notice).not.toContain("xoxb-test");
    const command = notice.match(/(\/usr\/bin\/env .+? slack read ([\w-]+))\b/u);
    if (!command?.[1] || !command[2]) throw new Error("Pane did not receive a runnable read command");
    const reader = Bun.spawn(["/bin/sh", "-c", command[1]], {
      cwd: folder, env: { HOME: folder, PATH: bin }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 4000,
    });
    const [code, out, err] = await Promise.all([reader.exited, new Response(reader.stdout).text(), new Response(reader.stderr).text()]);
    expect(code, err).toBe(0);
    const turn = readTurn(out);
    expect(turn).toEqual({ receipt: command[2], channel: "CPROJECT", thread: "1810000000.000001", message: text });
    await success(["slack", "reply", turn.receipt, "--stdin"], "Reviewed the notes.");
    await receiver.complete();
    expect(receiver.posts).toEqual([{ channel: "CPROJECT", thread: turn.thread, text: "Reviewed the notes." }]);
    const stale = await run(["slack", "read", turn.receipt]);
    expect(stale.code).toBe(1);
    expect(stale.out).toBe("");
  } finally {
    watcher.close();
    if (receiver?.child.exitCode === null) receiver.child.kill("SIGTERM");
    await receiver?.child.exited;
    await herdr.stop(true);
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);
