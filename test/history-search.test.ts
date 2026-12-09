import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function fixture(sniffer: string) {
  const home = mkdtempSync(join(tmpdir(), "ein-history-"));
  const env = {
    HOME: home, PATH: home, EIN_HOME: join(home, "ein"), EIN_CONFIG: join(home, "config.json"),
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"),
  };
  function put(name: string, text: string, mode = 0o600) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
  }
  put("ein/bin/sniffer", `#!${process.execPath}\n${sniffer}`, 0o700);
  const argv = (entry: string[]) => [process.execPath, "--no-env-file", ...entry, "history", "search", "--query", "needle"];
  return {
    home, put,
    run(prelude?: string) {
      const entry = prelude ? ["-e", prelude, "ein"] : ["src/cli.ts"];
      return Bun.spawnSync(argv(entry), { env, timeout: 8_000, killSignal: "SIGKILL" });
    },
    start() {
      return Bun.spawn(argv(["src/cli.ts"]), { env, stdout: "pipe", stderr: "pipe" });
    },
    [Symbol.dispose]() { rmSync(home, { recursive: true, force: true }); },
  };
}

const jsonl = (...rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n");
const meta = (id: string, cwd?: string) => ({ type: "session_meta", payload: { id, cwd } });
const event = (message: string) => ({ type: "event_msg", payload: { type: "user_message", message } });
const user = (content: string, cwd?: string) => ({ type: "user", cwd, message: { role: "user", content } });

test("history search returns project-scoped agy requests and skips unreadable history (#78)", () => {
  using f = fixture(`
    const folder = process.argv[4];
    console.log(JSON.stringify({ projectId: !folder || folder.endsWith("/project") ? "current" : "other" }));
  `);
  const profile = ".gemini/antigravity-cli";
  const index = `${profile}/conversation_summaries.db`;
  const legacyIndex = ".gemini/antigravity-ide/conversation_summaries.db";
  const transcript = `${profile}/brain/local/.system_generated/logs/transcript.jsonl`;
  const workspace = (name: string) => JSON.stringify([pathToFileURL(join(f.home, name)).href]);
  f.put(".gemini/antigravity/conversation_summaries.db", "not a readable database");
  f.put(".gemini/GEMINI.md", "needle standing instruction");
  f.put(transcript, jsonl(
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "Needle native request" },
    { type: "PLANNER_RESPONSE", source: "USER_EXPLICIT", content: "needle assistant reply" },
    { type: "USER_INPUT", source: "USER_EXPLICIT", content: "Unrelated request" },
  ));
  f.put(legacyIndex, "");
  {
    using db = new Database(join(f.home, legacyIndex));
    db.exec("CREATE TABLE conversation_summaries (conversation_id, workspace_uris, preview)");
    db.query("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run("legacy", workspace("project"), "needle preview only");
  }
  {
    using db = new Database(join(f.home, index));
    db.exec("CREATE TABLE conversation_summaries (conversation_id, workspace_uris)");
    db.exec("CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id, chunk_index UNINDEXED, user_body, user_step_byte_offsets UNINDEXED)");
    for (const [id, folder, body] of [["local", "project", "Needle 원래 요청"], ["away", "other", "needle other project"]] as const) {
      db.query("INSERT INTO conversation_summaries VALUES (?, ?)").run(id, workspace(folder));
      db.query("INSERT INTO conversations_fts VALUES (?, 0, ?, '[[7,0]]')").run(id, body);
    }
  }

  const result = f.run();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stderr.toString()).toBe("");
  expect(new Set(result.stdout.toString().trim().split("\n\n"))).toEqual(new Set([
    `[agy] ${join(f.home, index)}#local/step/7\nNeedle 원래 요청`,
    `[agy] ${join(f.home, transcript)}#1\nNeedle native request`,
  ]));
});

test("history search prints an agy request once and prefers the native transcript line (#78)", () => {
  using f = fixture(`console.log(JSON.stringify({ projectId: "current" }));`);
  const profile = ".gemini/antigravity-cli";
  const index = `${profile}/conversation_summaries.db`;
  const transcript = `${profile}/brain/local/.system_generated/logs/transcript.jsonl`;
  const folder = pathToFileURL(join(f.home, "project")).href;
  f.put(transcript, jsonl({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "Needle shared request" }));
  f.put(index, "");
  {
    using db = new Database(join(f.home, index));
    db.exec("CREATE TABLE conversation_summaries (conversation_id, workspace_uris)");
    db.exec("CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id, chunk_index UNINDEXED, user_body, user_step_byte_offsets UNINDEXED)");
    db.query("INSERT INTO conversation_summaries VALUES (?, ?)").run("local", JSON.stringify([folder]));
    db.query("INSERT INTO conversations_fts VALUES (?, 0, ?, '[[7,0]]')").run("local", "Needle shared request");
  }

  const result = f.run();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString().trim().split("\n\n")).toEqual([`[agy] ${join(f.home, transcript)}#1\nNeedle shared request`]);
});

async function created(path: string) {
  const ready = Promise.withResolvers<void>();
  const watcher = watch(dirname(path), () => { if (existsSync(path)) ready.resolve(); });
  try {
    if (existsSync(path)) ready.resolve();
    await ready.promise;
  } finally {
    watcher.close();
  }
}

// Records each scope lookup; a lookup of a folder ending in /stalled publishes its PID and blocks on a FIFO.
const recordingSniffer = `
  import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
  import { join } from "node:path";
  const home = process.env.HOME;
  appendFileSync(join(home, "lookups"), (process.argv[4] ?? "current") + "\\n");
  if (process.argv[4]?.endsWith("/stalled")) {
    writeFileSync(join(home, "stalled.tmp"), String(process.pid));
    renameSync(join(home, "stalled.tmp"), join(home, "stalled.pid"));
    readFileSync(join(home, "block"));
  }
  console.log(JSON.stringify({ projectId: "project" }));
`;

test("history search releases unrelated bodies before the end of each provider scan", () => {
  using f = fixture('console.log(JSON.stringify({ projectId: "project" }));');
  const folder = join(f.home, "project"), other = join(f.home, "other");
  const bodySize = 256 * 1024;
  for (let i = 0; i < 64; i++) {
    const name = String(i).padStart(2, "0");
    const nonmatch = `${name}: ` + "x".repeat(bodySize);
    f.put(`codex/archived_sessions/${name}.jsonl`, jsonl(meta(name, other), event(nonmatch)));
    f.put(`claude/projects/other/${name}.jsonl`, jsonl(user(nonmatch, other)));
  }
  f.put("codex/archived_sessions/--start.jsonl", jsonl({ probe: "codexStart" }));
  f.put("codex/history.jsonl", jsonl({ probe: "codexEnd" }, { session_id: "main", cwd: folder, text: "Needle Codex" }));
  f.put("codex/sessions/main.jsonl", jsonl(meta("main", folder), event("Needle Codex"), event("Needle Codex")));
  f.put("codex/sessions/response.jsonl", jsonl(meta("response", folder),
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "needle fallback" }] } },
    event("A nonmatching event still supersedes the response")));
  f.put("claude/projects/other/--start.jsonl", jsonl({ probe: "claudeStart" }));
  f.put("claude/projects/other/mixed.jsonl", jsonl(user("needle ambiguous"), user("unrelated", other), user("also unrelated", folder)));
  f.put("claude/projects/other/valid.jsonl", jsonl(user("Needle Claude", folder)));
  f.put("claude/history.jsonl", jsonl({ probe: "claudeEnd" }, { sessionId: "valid", project: folder, display: "Needle Claude" }));

  // Force collection at file markers rather than sampling RSS or relying on GC timing.
  const result = f.run(`
    import { heapStats } from "bun:jsc";
    const parse = JSON.parse;
    JSON.parse = (text, ...args) => {
      const row = parse(text, ...args);
      if (row?.probe) {
        Bun.gc(true);
        console.error(row.probe + " " + heapStats().heapSize);
      }
      return row;
    };
    await import("./src/cli");
  `);
  expect(result.exitCode).toBe(0);
  const samples = new Map(result.stderr.toString().trim().split("\n").map(line => {
    const [label, bytes] = line.split(" ");
    return [label, Number(bytes)];
  }));
  for (const tool of ["codex", "claude"]) {
    const growth = Number(samples.get(tool + "End")) - Number(samples.get(tool + "Start"));
    expect(growth, `${tool}: unrelated bodies retained after collection (bytes)`).toBeLessThan(8 * 1024 * 1024);
  }
  expect(result.stdout.toString().split("\n").filter(line => line.startsWith("Needle"))).toEqual([
    "Needle Codex", "Needle Codex", "Needle Claude",
  ]);
  expect(result.stdout.toString()).not.toContain("needle fallback");
  expect(result.stdout.toString()).not.toContain("needle ambiguous");
});

test("history search kills a stalled scope check, drops its results, and continues", () => {
  using f = fixture(`
    import { readFileSync, writeFileSync, writeSync } from "node:fs";
    import { join } from "node:path";
    writeSync(1, '{"projectId":"project"}\\n');
    if (process.argv[4]?.endsWith("/stalled")) {
      writeFileSync(join(process.env.HOME, "stalled.pid"), String(process.pid));
      readFileSync(join(process.env.HOME, "block"));
    }
  `);
  expect(Bun.spawnSync(["/usr/bin/mkfifo", join(f.home, "block")]).exitCode).toBe(0);
  f.put("codex/sessions/a.jsonl", jsonl(meta("stalled", join(f.home, "stalled")), event("needle stalled"), event("needle same folder")));
  f.put("codex/sessions/b.jsonl", jsonl(meta("healthy", join(f.home, "healthy")), event("needle healthy")));
  const pidFile = join(f.home, "stalled.pid");
  try {
    const result = f.run();
    expect(existsSync(pidFile)).toBe(true);
    expect(result.exitCode, "CLI did not finish with the stalled Sniffer").toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toContain("needle healthy");
    expect(result.stdout.toString()).not.toContain("needle stalled");
    expect(result.stdout.toString()).not.toContain("needle same folder");
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow(/ESRCH/);
  } finally {
    // On the original code the outer guard kills the CLI, not its Sniffer.
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  }
}, 12_000);

test.each([["malformed JSON", '"not json"'], ["JSON without a project", "{}"]])(
  "history search omits a folder whose scope check returns %s and continues", (_label, output) => {
    using f = fixture(`console.log(process.argv[4]?.endsWith("/broken") ? ${output} : JSON.stringify({ projectId: "project" }));`);
    f.put("codex/sessions/a.jsonl", jsonl(meta("broken", join(f.home, "broken")), event("needle broken")));
    f.put("codex/sessions/b.jsonl", jsonl(meta("healthy", join(f.home, "healthy")), event("needle healthy")));
    const result = f.run();
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString()).toContain("needle healthy");
    expect(result.stdout.toString()).not.toContain("needle broken");
  });

test("history search fails without results and stops Sniffer when the current project check exceeds its limit", () => {
  using f = fixture(`
    import { readFileSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const home = process.env.HOME;
    if (process.argv[4] === undefined) {
      writeFileSync(join(home, "current.tmp"), String(process.pid));
      renameSync(join(home, "current.tmp"), join(home, "current.pid"));
      readFileSync(join(home, "block"));
    }
    console.log(JSON.stringify({ projectId: "project" }));
  `);
  expect(Bun.spawnSync(["/usr/bin/mkfifo", join(f.home, "block")]).exitCode).toBe(0);
  f.put("codex/sessions/a.jsonl", jsonl(meta("a", join(f.home, "project")), event("needle current")));
  const result = f.run();
  const pidFile = join(f.home, "current.pid");
  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
  try {
    expect(pid).toBeGreaterThan(0);
    expect(result.exitCode, "CLI did not finish with the stalled current project check").toBe(1);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString().trim()).not.toBe("");
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  } finally {
    if (pid > 0) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  }
}, 12_000);

test("history search stops scanning without results or lookups once the CLI is asked to shut down", () => {
  using f = fixture(recordingSniffer);
  const folder = join(f.home, "project");
  f.put("codex/sessions/a.jsonl", jsonl(meta("a", folder), event("needle before"), { probe: "shutdown" }, event("needle after")));
  f.put("codex/sessions/b.jsonl", jsonl(meta("b", folder), event("needle later")));
  // Run the CLI's own shutdown listener at a known row of the scan instead of racing a real signal.
  const result = f.run(`
    const parse = JSON.parse;
    JSON.parse = (text, ...args) => {
      const row = parse(text, ...args);
      if (row?.probe === "shutdown") process.emit("SIGTERM");
      return row;
    };
    await import("./src/cli");
  `);
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
  expect(readFileSync(join(f.home, "lookups"), "utf8")).toBe("current\n");
});

test("history search kills a pending scope check and looks up nothing more when the CLI receives SIGTERM", async () => {
  using f = fixture(recordingSniffer);
  expect(Bun.spawnSync(["/usr/bin/mkfifo", join(f.home, "block")]).exitCode).toBe(0);
  f.put("codex/sessions/a.jsonl", jsonl(meta("stalled", join(f.home, "stalled")), event("needle stalled")));
  f.put("codex/sessions/b.jsonl", jsonl(meta("healthy", join(f.home, "healthy")), event("needle healthy")));
  const pidFile = join(f.home, "stalled.pid");
  const cli = f.start();
  let pid = 0;
  try {
    await Promise.race([created(pidFile),
      cli.exited.then(() => { throw new Error("CLI exited before the scope check stalled"); })]);
    pid = Number(readFileSync(pidFile, "utf8"));
    expect(pid).toBeGreaterThan(0);
    cli.kill("SIGTERM");
    expect(await cli.exited).toBe(0);
    expect(await new Response(cli.stdout).text()).toBe("");
    expect(await new Response(cli.stderr).text()).toBe("");
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    const lookups = readFileSync(join(f.home, "lookups"), "utf8").trim().split("\n");
    expect(lookups).toHaveLength(2);
    expect(lookups[0]).toBe("current");
    expect(lookups[1]).toEndWith("/stalled");
  } finally {
    cli.kill("SIGKILL");
    await cli.exited;
    if (pid > 0) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
  }
}, 12_000);
