import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readTurn, sessionFixture } from "./fixtures/attached-session";

const checkProgram = `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
if (existsSync("check.cache")) process.exit(2);
writeFileSync("check.cache", "local only");
console.log("check cwd " + process.cwd());
console.log(await Bun.file("state.txt").text());
if ((await Bun.file("state.txt").text()) === "incomplete") process.exit(1);
`;
const proposed = ["check-state", "--verify"];

function commitProject(project: string, bin: string) {
  const git = Bun.which("git");
  if (!git) throw new Error("Git is required for the project fixture");
  symlinkSync(git, join(bin, "git"));
  execFileSync(git, ["init", "--quiet", project]);
  execFileSync(git, ["-C", project, "add", "."]);
  execFileSync(git, ["-C", project, "-c", "user.name=Test", "-c", "user.email=t@example.test", "-c",
    "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "-qm", "base"]);
}

const commandTest = process.platform === "darwin" ? test : test.skip;
commandTest.each(["investigation", "edit", "denial", "paused check exit"])("%s checks its snapshot according to the owner’s decision", async kind => {
  const { folder, bin, configFile, success, connect } = sessionFixture("Verify the project", { FIXTURE_MANUAL_EVENTS: "1" });
  const project = join(folder, "project");
  mkdirSync(project);
  writeFileSync(join(project, "state.txt"), "original");
  if (kind === "edit") commitProject(project, bin);
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, projects: { sample: { path: project } }, taskVerification: { enabled: true } }));
  const pausedCheck = `#!${process.execPath}
import { renameSync } from "node:fs";
await Bun.write("check.pid.tmp", String(process.pid));
renameSync("check.pid.tmp", "check.pid");
await Bun.sleep(30000);
`;
  writeFileSync(join(bin, "check-state"), kind === "paused check exit" ? pausedCheck : checkProgram, { mode: 0o700 });
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { join } from "node:path";
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
const prompt = await Bun.stdin.text();
const input = JSON.parse(prompt.split("\\n").at(-1));
const verifier = prompt.startsWith("Independently verify");
appendFileSync(join(process.env.HOME, "model-calls"), JSON.stringify({ verifier, attempt:input.attempt, cwd:process.cwd(), sandbox:process.argv[process.argv.indexOf("--sandbox")+1], warnings:input.warnings })+"\\n");
let result;
if (verifier) {
  result = { decision:"pass", findings:[{criterion:0,met:true,evidence:"Read the state file"}], feedback:"" };
} else {
  if (${kind === "edit"}) await Bun.write("state.txt", input.attempt === 1 ? "incomplete" : "ready");
  result = { reply:"All tests passed.", evidence:[], commands:input.attempt === 1 ? [{command:${JSON.stringify(proposed)}, reason:"Check the saved state"}] : [] };
}
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}}));
console.log(JSON.stringify({type:"turn.completed"}));
`, { mode: 0o700 });
  const receiver = connect(undefined, kind === "denial" ? 2 : 3);
  try {
    await receiver.ready();
    const first = readTurn(await success(["slack", "next", "--session", "lead"]));
    const criteria = kind === "edit" ? [] : ["Report the state"];
    const id = (await success(["slack", "delegate", first.receipt, "--stdin"], JSON.stringify({
      project: "sample", goal: "Verify state", checks: [{ path: "state.txt" }], criteria,
    }))).trim();
    await receiver.waitFor(() => receiver.posts.length > 0);
    const notification = z.object({ text: z.string() }).parse(receiver.posts[0]);
    const approvalId = notification.text.match(/작업 검수 항상 허용 ([\w-]+)/u)?.[1];
    expect(approvalId).toBeDefined();
    const pending = JSON.parse(await success(["slack", "task", "status", id]));
    expect(pending.phase).toBe("awaiting_command");
    expect(pending.commandApproval.checks).toHaveLength(1);
    expect(pending.commandApproval.command).toEqual(proposed);
    receiver.child.send({ id: "grant", event: { type: "message", user: "UOWNER", ts: "1810000090.000000", thread_ts: first.thread,
      text: (kind === "denial" ? "작업 검수 거절 " : "작업 검수 항상 허용 ") + approvalId } });
    if (kind === "paused check exit") {
      const reviews = join(folder, ".ein", "task-worktrees");
      const markers = new Bun.Glob("review-*/check.pid");
      const deadline = AbortSignal.timeout(4000);
      let marker;
      while (!(marker = [...markers.scanSync({ cwd: reviews, absolute: true })][0])) {
        deadline.throwIfAborted();
        await Bun.sleep(20);
      }
      const pid = Number(readFileSync(marker, "utf8"));
      expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
      await success(["slack", "task", "pause", id]);
      expect(JSON.parse(await success(["slack", "task", "status", id])).phase).toBe("paused");
      process.kill(pid, "SIGKILL");
      const handoff = readTurn(await success(["slack", "next", "--session", "lead"]));
      expect(handoff.message).toContain("일시정지");
      expect(JSON.parse(await success(["slack", "task", "status", id]))).toMatchObject({
        phase: "escalated", attempts: [{ attempt: 1, outcome: "escalated" }],
      });
      expect(() => process.kill(pid, 0)).toThrow();
      return;
    }
    await receiver.complete();
    if (kind === "denial") {
      const review = readTurn(await success(["slack", "next", "--session", "lead"]));
      expect(review.message).toContain("거절");
      const status = JSON.parse(await success(["slack", "task", "status", id]));
      expect(status).toMatchObject({ phase: "escalated", attempt: 1,
        attempts: [{ outcome: "escalated", evidence: { checks: [{ path: "state.txt", matched: true }],
          skipped: [{ command: proposed }] } }] });
      expect(readFileSync(join(folder, "model-calls"), "utf8").trim().split("\n")).toHaveLength(1);
      return;
    }
    const status = JSON.parse(await success(["slack", "task", "status", id]));
    expect(status.phase).toBe("approved");
    const attempts = z.array(z.object({
      outcome: z.string(), evidence: z.object({ checks: z.array(z.object({
        exitCode: z.number().nullable().optional(), stdout: z.string().optional(), matched: z.boolean(),
      })) }),
    })).parse(status.attempts);
    expect(attempts.map(a => a.outcome)).toEqual(kind === "edit" ? ["rework","approved"] : ["approved"]);
    expect(attempts.map(a => a.evidence.checks[1]?.exitCode)).toEqual(kind === "edit" ? [1,0] : [0]);
    const output = attempts.at(-1)?.evidence.checks[1]?.stdout ?? "";
    expect(output).toContain(kind === "edit" ? "ready" : "original");
    expect(output).toContain("/review-");
    expect(readFileSync(join(project, "state.txt"), "utf8")).toBe("original");
    expect(existsSync(join(project, "check.cache"))).toBe(false);
    const calls = readFileSync(join(folder, "model-calls"), "utf8").trim().split("\n").map(line =>
      z.object({ verifier:z.boolean(), attempt:z.number(), sandbox:z.string(), cwd:z.string(), warnings:z.array(z.string()).optional() }).parse(JSON.parse(line)));
    expect(calls.map(c => [c.verifier,c.attempt,c.sandbox])).toEqual(kind === "edit"
      ? [[false,1,"workspace-write"],[false,2,"workspace-write"]] : [[false,1,"workspace-write"],[true,1,"read-only"]]);
    expect(calls.every(c => c.cwd !== project)).toBe(true);
    if (kind === "investigation") expect(calls[1]?.warnings?.[0]).toContain("테스트");
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 20000);

commandTest("an explicit frozen install needs inventory approval and hands off missing optional packages", async () => {
  const { folder, bin, configFile, success, connect } = sessionFixture("Check the install", { FIXTURE_MANUAL_EVENTS: "2" });
  const project = join(folder, "project");
  mkdirSync(project);
  const optional = { "ein-uncached-native": "1.0.0" };
  writeFileSync(join(project, "package.json"), JSON.stringify({ optionalDependencies: optional }));
  // A locked, platform-applicable package with no artifact in this fixture's Bun cache.
  writeFileSync(join(project, "bun.lock"), JSON.stringify({
    lockfileVersion: 2, configVersion: 1, workspaces: { "": { optionalDependencies: optional } },
    packages: { "ein-uncached-native": ["ein-uncached-native@1.0.0", "", { os: process.platform, cpu: process.arch },
      "sha512-" + Buffer.alloc(64).toString("base64")] },
  }));
  commitProject(project, bin);
  symlinkSync(process.execPath, join(bin, "bun"));
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, projects: { sample: { path: project } }, taskVerification: { enabled: true } }));
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
await Bun.stdin.text();
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify({reply:"Ready for verification",evidence:[]})}}));
console.log(JSON.stringify({type:"turn.completed"}));
`, { mode: 0o700 });
  const install = ["bun", "install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--backend=copyfile"];
  const inventory = ["bun", "pm", "licenses", "--json"];
  const receiver = connect();
  try {
    await receiver.ready();
    const first = readTurn(await success(["slack", "next", "--session", "lead"]));
    const id = (await success(["slack", "delegate", first.receipt, "--stdin"], JSON.stringify({
      project: "sample", goal: "Verify the frozen install", checks: [{ command: install }],
    }))).trim();
    for (const [index, command] of [install, inventory].entries()) {
      const askedOrCompleted = () => receiver.posts.map(post => z.object({ text: z.string() }).parse(post).text)
        .find(text => text.includes(JSON.stringify(command)) || text.includes("자동 검사 통과"));
      await receiver.waitFor(() => Boolean(askedOrCompleted()));
      const status = JSON.parse(await success(["slack", "task", "status", id]));
      expect(status).toMatchObject({ phase: "awaiting_command", commandApproval: { command, checks: [] } });
      const approval = status.commandApproval.id;
      expect(askedOrCompleted()).toContain("작업 검수 이번만 허용 " + approval);
      receiver.child.send({ id: "grant-" + index, event: { type: "message", user: "UOWNER", ts: `181000009${index}.000000`,
        thread_ts: first.thread, text: "작업 검수 이번만 허용 " + approval } });
    }
    const handoff = readTurn(await success(["slack", "next", "--session", "lead"]));
    expect(handoff.message).toContain("보류");
    expect(handoff.message).toContain("not installed");
    const status = JSON.parse(await success(["slack", "task", "status", id]));
    expect(status).toMatchObject({ phase: "escalated", attempt: 1,
      attempts: [{ outcome: "escalated", evidence: { checks: [] } }] });
  } finally {
    receiver.child.kill("SIGTERM");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, 20000);
