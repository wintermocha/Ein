import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("orchestrate recovers an ACKed mention and an accepted POST, then sends only new thread context to the same session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-orchestrate-cli-"));
  const bin = join(dir, "bin");
  const project = join(dir, "project");
  const configFile = join(dir, "config.json");
  const config = {
    team: "TTEST", herdrWorkspace: "Ein-AEIN", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CPROJECT"],
    stateFile: "state.sqlite", projects: { ein: { path: "project", channels: ["CPROJECT"] } },
  };
  const rows = (filename: string) => {
    const file = join(dir, filename);
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  };
  const run = async (phase: string, runner: string) => {
    const models = { codex: phase === "followup" ? "changed-model" : "configured-model" };
    writeFileSync(configFile, JSON.stringify({ ...config, runner, models }));
    const child = Bun.spawn([
      process.execPath, "--no-env-file", "--preload", "./test/fixtures/orchestrate-slack.ts", "src/cli.ts", "orchestrate",
    ], {
      env: { HOME: dir, PATH: bin, EIN_CONFIG: configFile, FIXTURE_ROOT: dir, FIXTURE_PHASE: phase,
        EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 7000, killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { out, err, code };
  };
  try {
    mkdirSync(bin);
    mkdirSync(project);
    const fixture = readFileSync(join(import.meta.dir, "fixtures", "orchestrate-herdr.ts"), "utf8");
    writeFileSync(join(bin, "herdr"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
    for (const runner of ["codex", "claude"]) {
      writeFileSync(join(bin, runner), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    }
    expect(await run("crash", "codex")).toEqual({ code: 42, out: "", err: "" });
    expect(rows("posts.jsonl")).toHaveLength(0);
    expect(await run("recover", "codex")).toEqual({ code: 43, out: "", err: "" });
    expect(rows("posts.jsonl")).toHaveLength(1);
    expect(await run("followup", "claude")).toEqual({ code: 0, out: "", err: "" });
    expect(rows("acks.jsonl")).toEqual([["crash", "mention"], ["followup", "mention"], ["followup", "overlap"], ["followup", "reply"]]);
    expect(rows("reconciled.jsonl")).toEqual([["CPROJECT", "1000000000.000001"]]);
    expect(rows("thread-reads.jsonl")).toEqual([
      ["recover", "CPROJECT", "1000000000.000001", "1000000000.000001", "1000000001.000001"],
      ["followup", "CPROJECT", "1000000000.000001", "1000000001.000001", "1000000002.000001"],
    ]);

    const calls = rows("herdr.jsonl");
    expect(calls.filter(call => call.command === "tab create").map(call => call.cwd)).toEqual([project]);
    expect(calls.filter(call => call.command === "agent start").map(call => [call.kind, call.model]))
      .toEqual([["codex", "configured-model"]]);
    const turns = calls.filter(call => call.command === "agent prompt");
    expect(turns).toHaveLength(2);
    expect(new Set(turns.map(turn => turn.jobId)).size).toBe(2);
    expect(new Set(turns.map(turn => turn.pane)).size).toBe(1);
    expect(turns.some(turn => turn.role === "main")).toBe(false);
    const prompts: string[] = turns.map(turn => turn.prompt);
    const messages = prompts.map(prompt => {
      const frame = prompt.split("\n").find(line => line.startsWith("EIN_THREAD "))!;
      return JSON.parse(frame.slice("EIN_THREAD ".length));
    });
    expect(messages).toEqual([
      { kind: "initial", messages: [
        { ts: "1000000000.000001", user: "UDESIGN", text: "The rollout starts on Tuesday." },
        { ts: "1000000000.000002", user: "UOPS", text: "Start with the blue cluster." },
      ] },
      { kind: "delta", messages: [{ ts: "1000000001.000002", user: "UOPS", text: "Green is ready now." }] },
    ]);
    expect(prompts[0]!.match(/summarize the rollout/g)).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/Green is ready|What changed|A later decision/);
    expect(prompts[1]!.match(/What changed since then/g)).toHaveLength(1);
    expect(prompts[1]).not.toMatch(/The rollout starts|the blue cluster|summarize the rollout|A later decision/);
    expect(rows("posts.jsonl").map(post => [post.channel, post.thread_ts, post.text])).toEqual(
      turns.map(turn => ["CPROJECT", "1000000000.000001", `verified job ${turn.jobId}`]),
    );
    const reactions = rows("reactions.jsonl") as { name: string; timestamp: string }[];
    expect(reactions.every(reaction => reaction.name === "eyes")).toBe(true);
    expect(reactions.map(reaction => reaction.timestamp)).toEqual(["1000000001.000001", "1000000002.000001"]);
    const statusPosts = rows("status-posts.jsonl") as { metadata?: { event_payload?: { status_id?: string } } }[];
    const statusIds = statusPosts.map(post => post.metadata?.event_payload?.status_id).filter(Boolean);
    expect(statusIds.length).toBeGreaterThanOrEqual(1);
    expect(new Set(statusIds).size).toBe(statusIds.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 24_000);
