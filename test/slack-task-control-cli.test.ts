import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReceiverState } from "../src/state";
import { taskSpec } from "../src/orchestrator/task-spec";
import { readTurn, sessionFixture } from "./fixtures/attached-session";

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4000;
  let ready = await check();
  while (!ready && Date.now() < deadline) {
    await Bun.sleep(20);
    ready = await check();
  }
  if (!ready) throw new Error("Worker did not reach the expected state");
}

test("local CLI and owner Slack commands cancel preserved tasks through the attached receiver", async () => {
  const { folder, configFile, connect, success } = sessionFixture(undefined, { FIXTURE_MANUAL_EVENTS: "1" });
  let receiver: ReturnType<typeof connect> | undefined;
  try {
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    writeFileSync(configFile, JSON.stringify({ ...config, taskVerification: { enabled: true } }));
    const session = JSON.stringify(["UOWNER", folder, "session:lead"]);
    const state = new ReceiverState(join(folder, "state.sqlite"), "TTEST", "UBOT", { session });
    const root = "1810000000.000001";
    function seed(key: string) {
      const inbox = state.inbox!;
      const receipt = inbox.enqueue({ key, channel: "CPROJECT", threadTs: root, user: "UOWNER", text: key });
      expect(inbox.claim(false)?.receipt).toBe(receipt);
      const id = inbox.tasks.delegate(receipt, taskSpec.parse({ goal: key, criteria: ["done"] }), folder, "codex");
      expect(inbox.tasks.setPaused(id, "pending")).toBe(true);
      return id;
    }
    let cliTask: string, slackTask: string;
    try { cliTask = seed("from-cli"); slackTask = seed("from-slack"); }
    finally { state.close(); }
    receiver = connect(undefined, 2);
    await receiver.ready();
    await success(["slack", "task", "cancel", cliTask]);
    expect(JSON.parse(await success(["slack", "task", "status", cliTask])).phase).toBe("cancelled");
    receiver.child.send({ id: "owner-cancel", event: { type: "message", user: "UOWNER", thread_ts: root,
      ts: "1810000003.000001", text: "작업 취소" } });
    await receiver.complete();
    expect(JSON.parse(await success(["slack", "task", "status", slackTask])).phase).toBe("cancelled");
    expect(receiver.posts).toHaveLength(2);
    for (const post of receiver.posts) expect(post).toMatchObject({ channel: "CPROJECT", thread: root });
  } finally {
    receiver?.child.kill("SIGTERM");
    await receiver?.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("a paused worker yields its slot and resumes the same process after the next task finishes", async () => {
  const { folder, bin, configFile, success, connect } = sessionFixture();
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, taskVerification: { enabled: true } }));
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" + [
    'import {appendFileSync, existsSync} from "node:fs";',
    'if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }',
    'const {goal} = JSON.parse((await Bun.stdin.text()).trimEnd().split("\\n").at(-1));',
    'appendFileSync(goal + ".started", process.pid + "\\n");',
    'while (!existsSync(goal + ".finish")) await Bun.sleep(20);',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({reply:goal,evidence:[]})}}));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:5,output_tokens:2}}));',
  ].join("\n"), {mode: 0o700});
  const next = async () => readTurn(await success(["slack", "next", "--session", "lead"]));
  const delegate = async (goal: string) => (await success(["slack", "delegate", (await next()).receipt, "--stdin"],
    JSON.stringify({goal, checks:[{path:goal + ".started"}]}))).trim();
  const status = async (id: string) => JSON.parse(await success(["slack", "task", "status", id]));
  const receiver = connect(undefined, 2, true);
  try {
    await receiver.ready();
    const a = await delegate("A");
    const b = await delegate("B");
    await until(() => existsSync(join(folder, ".ein", "task-worktrees", a, "A.started")));
    expect((await status(b)).phase).toBe("pending");
    await success(["slack", "task", "pause", a]);
    const paused = await status(a);
    expect(paused.phase).toBe("paused");
    await until(() => existsSync(join(folder, ".ein", "task-worktrees", b, "B.started")));
    await success(["slack", "task", "resume", a]);
    expect((await status(a)).phase).toBe("resume_pending");
    expect((await status(a)).activeMs).toBe(paused.activeMs);
    writeFileSync(join(folder, ".ein", "task-worktrees", b, "B.finish"), "");
    await until(async () => (await status(a)).phase === "running");
    writeFileSync(join(folder, ".ein", "task-worktrees", a, "A.finish"), "");
    await receiver.complete();
    expect((await status(a)).tokens).toBe(7);
    expect((await status(b)).phase).toBe("approved");
    expect(readFileSync(join(folder, ".ein", "task-worktrees", a, "A.started"), "utf8").trim().split("\n")).toHaveLength(1);
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("configured token budget stops further verification and waits for owner confirmation", async () => {
  const { folder, bin, configFile, success, connect } = sessionFixture(undefined, { FIXTURE_MANUAL_EVENTS: "1" });
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, taskVerification: { enabled: true, maxTokens: 10, maxMinutes: null } }));
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" + [
    'import {appendFileSync} from "node:fs";',
    'if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }',
    'const prompt = await Bun.stdin.text();',
    'const role = prompt.startsWith("Independently verify") ? "verifier" : "worker";',
    'appendFileSync(process.env.HOME + "/invocations", role + "\\n");',
    'const result = role === "worker" ? { reply:"ready", evidence:[] } : {decision:"rework",findings:[{criterion:0,met:false,evidence:"missing"}],feedback:"retry"};',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}}));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:4,output_tokens:2}}));',
  ].join("\n"), {mode: 0o700});
  const receiver = connect(undefined, 2);
  const next = async () => readTurn(await success(["slack", "next", "--session", "lead"]));
  try {
    await receiver.ready();
    const source = await next();
    const id = (await success(["slack", "delegate", source.receipt, "--stdin"],
      JSON.stringify({ goal: "Inspect", maxTokens: 100, criteria: ["Everything is ready"] }))).trim();
    await receiver.waitFor(() => receiver.posts.length === 1);
    const status = async () => JSON.parse(await success(["slack", "task", "status", id]));
    expect(await status()).toMatchObject({ phase: "awaiting_approval", tokens: 12, attempt: 1 });
    expect(receiver.posts[0]).toMatchObject({ thread: source.thread, text: expect.stringContaining("작업 이관 승인") });
    receiver.child.send({ id: "owner-approval", event: { type: "message", user: "UOWNER", ts: "1990000001.000001",
      thread_ts: source.thread, text: "작업 이관 승인 " + id } });
    const escalated = await next();
    expect(escalated.thread).toBe(source.thread);
    expect(escalated.message).toContain("토큰 상한");
    expect((await status()).phase).toBe("escalated");
    expect(readFileSync(join(folder, "invocations"), "utf8")).toBe("worker\nverifier\n");
    await success(["slack", "reply", escalated.receipt, "검수 중 예산에 도달했습니다."]);
    await receiver.waitFor(() => receiver.posts.some(p => (p as {text: string}).text === "검수 중 예산에 도달했습니다."));
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test("cancelling pending and live work sends one notice each and preserves the partial worktree", async () => {
  const {folder, bin, configFile, success, connect} = sessionFixture();
  const repo = join(folder, "project");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit",
    "--allow-empty", "--no-gpg-sign", "-qm", "initial"], {cwd: repo});
  symlinkSync(Bun.which("git")!, join(bin, "git"));
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({...config, taskVerification: {enabled: true}, projects: {test: {path: repo}}}));
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" + [
    'if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }',
    'await Bun.stdin.text();',
    'await Bun.write("partial.txt", String(process.pid));',
    'await Bun.sleep(30000);',
  ].join("\n"), {mode: 0o700});
  const receiver = connect(undefined, 2, true);
  const delegate = async () => {
    const source = readTurn(await success(["slack", "next", "--session", "lead"]));
    return (await success(["slack", "delegate", source.receipt, "--stdin"],
      JSON.stringify({project:"test", mode:"write", goal:"prepare", checks:[{path:"partial.txt"}]}))).trim();
  };
  try {
    await receiver.ready();
    const a = await delegate(), b = await delegate();
    const partial = join(folder, ".ein", "task-worktrees", a, "partial.txt");
    await until(() => existsSync(partial));
    const pid = Number(readFileSync(partial, "utf8"));
    await success(["slack", "task", "cancel", b]);
    await success(["slack", "task", "cancel", a]);
    await success(["slack", "task", "cancel", a]);
    await receiver.complete();
    expect(() => process.kill(pid, 0)).toThrow();
    expect(readFileSync(partial, "utf8")).toBe(String(pid));
    expect(existsSync(join(folder, ".ein", "task-worktrees", b))).toBe(false);
    for (const id of [a, b]) {
      expect(JSON.parse(await success(["slack", "task", "status", id])).phase).toBe("cancelled");
      expect(receiver.posts.filter(post => JSON.stringify(post).includes(id))).toHaveLength(1);
    }
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);

test.each([
  ["worker", "SIGKILL"],
  ["verifier", "SIGKILL"],
  ["worker", "SIGCONT"],
] as const)("external exit of a paused %s (%s) hands off and releases the task", async (role, signal) => {
  const { folder, bin, configFile, success, connect } = sessionFixture(undefined, { FIXTURE_MANUAL_EVENTS: "1" });
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, taskVerification: { enabled: true } }));
  writeFileSync(join(bin, "codex"), "#!" + process.execPath + "\n" + [
    'import {existsSync} from "node:fs";',
    'if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }',
    'const prompt = await Bun.stdin.text();',
    'const role = prompt.startsWith("Independently verify") ? "verifier" : "worker";',
    'const {goal} = JSON.parse(prompt.trimEnd().split("\\n").at(-1));',
    'if (role === "worker") await Bun.write(goal + ".worker.pid", String(process.pid));',
    'await Bun.write(process.env.HOME + "/" + goal + "." + role + ".pid", String(process.pid));',
    'if (goal === "A" && role === ' + JSON.stringify(role) + ') { while (!existsSync(process.env.HOME + "/A.finish")) await Bun.sleep(20); }',
    'const result = role === "worker" ? {reply:goal,evidence:[]} : {decision:"pass",findings:[{criterion:0,met:true,evidence:"done"}]};',
    'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}}));',
    'console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:5,output_tokens:2}}));',
  ].join("\n"), {mode: 0o700});
  const receiver = connect(undefined, 2);
  const next = async () => readTurn(await success(["slack", "next", "--session", "lead"]));
  const status = async (id: string) => JSON.parse(await success(["slack", "task", "status", id]));
  let pid: number | undefined;
  try {
    await receiver.ready();
    const root = "1810000000.000001";
    const send = (name: string, ts: string) => receiver.child.send({ id: name,
      event: { type: "message", user: "UOWNER", thread_ts: root, ts, text: name } });
    const delegate = async (goal: string) => (await success(["slack", "delegate", (await next()).receipt, "--stdin"],
      JSON.stringify({goal, checks:[{path:goal + ".worker.pid"}], criteria:goal === "A" && role === "verifier" ? ["done"] : []}))).trim();
    const a = await delegate("A");
    const marker = join(folder, "A." + role + ".pid");
    await until(() => existsSync(marker));
    pid = Number(readFileSync(marker, "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
    await success(["slack", "task", "pause", a]);
    expect((await status(a)).phase).toBe("paused");
    if (signal === "SIGCONT") writeFileSync(join(folder, "A.finish"), "");
    process.kill(pid, signal);
    await until(async () => (await status(a)).phase === "escalated");
    const exited = await status(a);
    expect(exited).toMatchObject({ pausedFrom: null, holdReason: null, attempts: [
      { attempt: 1, outcome: "escalated", feedback: expect.stringContaining("일시정지") },
    ] });
    expect(() => process.kill(pid!, 0)).toThrow();
    pid = undefined;
    const handoff = await next();
    expect(handoff.message).toContain("일시정지");
    expect(handoff.message).toContain(a);
    expect(handoff.message).toContain(role === "worker" ? "워커" : "검수기");
    await success(["slack", "reply", handoff.receipt, "종료를 확인했습니다."]);
    send("second", "1810000000.000003");
    const b = await delegate("B");
    await until(async () => (await status(b)).phase === "approved");
    await receiver.complete();
    expect(receiver.posts).toHaveLength(2);
  } finally {
    if (pid && pid > 1) try { process.kill(pid, "SIGKILL"); } catch {}
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 16000);
