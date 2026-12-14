import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { readTurn, sessionFixture, sessionTestMs } from "./fixtures/attached-session";

const promptCall = z.object({
  reviewer: z.boolean(), attempt: z.number(), sandbox: z.string(), cwd: z.string(), criteria: z.array(z.string()), state: z.string(),
});

test("slack delegate keeps an explicit read worker isolated and read-only on retry", async () => {
  const { folder, bin, configFile, success, connect } = sessionFixture("Inspect the project");
  const project = join(folder, "project");
  const trace = join(folder, "prompt-calls");
  const criteria = ["Report the state from state.txt"];
  mkdirSync(project);
  writeFileSync(join(project, "state.txt"), "original");
  writeFileSync(trace, "");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, projects: { sample: { path: project } }, taskVerification: { enabled: true } }));
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
const prompt = await Bun.stdin.text();
const input = JSON.parse(prompt.split("\\n").at(-1));
const { attempt, criteria } = input;
const reviewer = "answer" in input && "revision" in input;
const sandbox = process.argv[process.argv.indexOf("--sandbox") + 1];
const state = await Bun.file("state.txt").text();
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ reviewer, attempt, sandbox, cwd: process.cwd(), criteria, state }) + "\\n");
let result;
if (reviewer) {
  const met = attempt > 1;
  result = { decision: met ? "pass" : "rework", findings: [{ criterion: 0, met, evidence: "Read state.txt" }],
    feedback: met ? "" : "Confirm the state again" };
} else {
  result = { reply: "The recorded state is " + state, evidence: ["state.txt"] };
}
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}}));
console.log(JSON.stringify({type:"turn.completed"}));
`, { mode: 0o700 });
  const receiver = connect(undefined, 1);
  const deadline = Promise.withResolvers<never>();
  let stage = "receiver readiness";
  const timer = setTimeout(() => deadline.reject(new Error(
    `Attached read timed out during ${stage}; fixture ${folder}\nPrompt trace:\n${readFileSync(trace, "utf8") || "(no calls)"}`,
  )), 12_000);
  function step<T>(label: string, pending: Promise<T>) {
    stage = label;
    return Promise.race([pending, deadline.promise]);
  }
  try {
    await step("receiver readiness", receiver.ready());
    const first = readTurn(await step("request receipt", success(["slack", "next", "--session", "lead"])));
    const id = (await step("delegation", success(["slack", "delegate", first.receipt, "--stdin"], JSON.stringify({
      project: "sample", mode: "read", goal: "Inspect state", criteria,
    })))).trim();
    await step("verified Slack delivery", receiver.complete());
    expect(JSON.parse(await step("task status", success(["slack", "task", "status", id])))).toMatchObject({
      phase: "approved", attempts: [{ attempt: 1, outcome: "rework" }, { attempt: 2, outcome: "approved" }],
    });
    const calls = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => promptCall.parse(JSON.parse(line)));
    const worktrees = join(folder, ".ein", "task-worktrees");
    expect(calls).toEqual([
      { reviewer: false, attempt: 1, cwd: join(worktrees, id), sandbox: "read-only", criteria, state: "original" },
      { reviewer: true, attempt: 1, cwd: expect.any(String), sandbox: "read-only", criteria, state: "original" },
      { reviewer: false, attempt: 2, cwd: join(worktrees, id), sandbox: "read-only", criteria, state: "original" },
      { reviewer: true, attempt: 2, cwd: expect.any(String), sandbox: "read-only", criteria, state: "original" },
    ]);
    for (const call of calls.filter(call => call.reviewer)) expect(call.cwd.startsWith(join(worktrees, "review-"))).toBe(true);
    expect(readFileSync(join(project, "state.txt"), "utf8")).toBe("original");
  } finally {
    clearTimeout(timer);
    receiver.child.kill("SIGTERM");
    const force = setTimeout(() => receiver.child.kill("SIGKILL"), 1500);
    try { await receiver.child.exited; }
    finally {
      clearTimeout(force);
      rmSync(folder, { recursive: true, force: true });
    }
  }
}, sessionTestMs);

test("the delegate guidance names the read mode for investigation-only work", async () => {
  const { configFile, success, connect, folder } = sessionFixture("Inspect the project");
  const config = JSON.parse(readFileSync(configFile, "utf8"));
  writeFileSync(configFile, JSON.stringify({ ...config, taskVerification: { enabled: true } }));
  const receiver = connect();
  try {
    await receiver.ready();
    const prompt = await success(["slack", "next", "--session", "lead"]);
    expect(prompt).toContain('"mode":"read"');
    const receipt = readTurn(prompt).receipt;
    expect(await success(["slack", "read", receipt])).toContain('"mode":"read"');
  } finally {
    receiver.child.kill("SIGKILL");
    await receiver.child.exited;
    rmSync(folder, { recursive: true, force: true });
  }
}, sessionTestMs);
