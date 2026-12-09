import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionLostError } from "../src/orchestrator/turn-files";
import { createHarness } from "./fixtures/dispatch";

const fakeCommand = join(import.meta.dir, "fixtures", "lifecycle-command.ts");
const template = [process.execPath, "--no-env-file", fakeCommand] as const;

async function peer() {
  const rows: string[][] = [];
  const events = new EventTarget();
  const server = createServer(socket => {
    let data = "";
    socket.setEncoding("utf8").on("data", chunk => {
      data += chunk;
      const newline = data.indexOf("\n");
      if (newline === -1) return;
      rows.push(JSON.parse(data.slice(0, newline)));
      data = data.slice(newline + 1);
      events.dispatchEvent(new Event("arrived"));
    });
    socket.on("close", () => events.dispatchEvent(new Event("closed")));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(1_000) });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not bind to TCP");
  return {
    port: String(address.port),
    async read(count: number) {
      const signal = AbortSignal.timeout(3_000);
      while (rows.length < count) await once(events, "arrived", { signal });
      return rows;
    },
    closed: () => once(events, "closed", { signal: AbortSignal.timeout(4_000) }),
    close: () => server.close(),
  };
}

test("orchestration dispatches lifecycle hook argv literally, including lost and held", async () => {
  const receiver = await peer();
  const text = `two words\n"; $(printf bad) \${HOME} * {status}`;
  const command = (mode: string): [string, ...string[]] => [
    ...template, mode, receiver.port, "task={taskId}", "{project}", "{status}", "{text}", "",
  ];
  const harness = createHarness(async request => {
    if (request.jobId === 2) throw new SessionLostError();
    return { kind: "reply", text };
  }, {
    hooks: { onTaskDone: command("ok"), onSessionLost: command("ok"), onTaskHeld: command("ok"), onTaskReport: command("ok") },
  });
  try {
    harness.send("finish");
    harness.send("lose", { channel: "DOTHER" });
    await harness.dispatcher.idle();
    expect(harness.settle().map(delivery => delivery.text)).toEqual([text]);
    const lost = new SessionLostError().message;
    expect(await receiver.read(5)).toEqual(expect.arrayContaining([
      ["task=1", "", "running", "", ""],
      ["task=1", "", "done", text, ""],
      ["task=2", "", "running", "", ""],
      ["task=2", "", "held", lost, ""],
      ["task=2", "", "lost", lost, ""],
    ]));
  } finally {
    await harness.close();
    receiver.close();
  }
});

test("a project result reports its project and text once, and claiming the summary turn does not report again", async () => {
  const receiver = await peer();
  const folder = mkdtempSync(join(tmpdir(), "ein-hook-summary-"));
  const file = join(folder, "state.sqlite");
  const harness = createHarness(async request => {
    if (request.role === "conversation" && request.input.includes("also inspect backend") && !request.input.includes("BACKEND_RESULT")) {
      return { kind: "assign", project: "api" };
    }
    if (request.role === "project") return { kind: "reply", text: "BACKEND_RESULT" };
    return { kind: "reply", text: request.input.includes("BACKEND_RESULT") ? "summarized" : "web ready" };
  }, { file, hooks: { onTaskReport: [...template, "ok", receiver.port, "{taskId}", "{project}", "{status}", "{text}"] } });
  try {
    const root = harness.send("project:web inspect front end");
    await harness.dispatcher.idle();
    harness.settle();
    harness.send("also inspect backend", { root });
    await harness.dispatcher.idle();
    expect(harness.settle().map(delivery => delivery.text)).toEqual(["summarized"]);
    const rows = await receiver.read(4);
    expect(rows.filter(([task, , status]) => task === "2" && status === "verifying"))
      .toEqual([["2", "api", "verifying", "BACKEND_RESULT"]]);
    using db = new Database(file, { readonly: true });
    const claims = db.query<{ transition: string }, []>("SELECT transition FROM lifecycle_hook_claims").all()
      .map(row => JSON.parse(row.transition) as [string, number, string, string | null])
      .filter(([task, , status]) => task === "2" && status !== "done").sort((a, b) => a[1] - b[1]);
    expect(claims.map(([, , status]) => status)).toEqual(["running", "running", "verifying"]);
  } finally {
    await harness.close();
    receiver.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a missing executable and a hung report do not prevent task or Slack delivery", async () => {
  const receiver = await peer();
  const folder = mkdtempSync(join(tmpdir(), "ein-hook-"));
  const harness = createHarness(async () => ({ kind: "reply", text: "finished" }), {
    file: join(folder, "state.sqlite"),
    hooks: {
      onTaskReport: [...template, "hang", receiver.port, "{status}"],
      onTaskDone: [join(folder, "not-installed")],
    },
  });
  try {
    const closed = receiver.closed();
    harness.send("finish");
    await harness.dispatcher.idle();
    expect(harness.settle().map(item => item.text)).toEqual(["finished"]);
    expect(await receiver.read(1)).toEqual([["running"]]);
    await closed;
    harness.send("next");
    await harness.dispatcher.idle();
    expect(harness.settle().map(item => item.text)).toEqual(["finished"]);
  } finally {
    await harness.close();
    receiver.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("committed hook keys survive reopening SQLite and rolled-back transitions never launch", async () => {
  const folder = mkdtempSync(join(tmpdir(), "ein-hook-reopen-"));
  const output = join(folder, "invocations.jsonl");
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { Database } from "bun:sqlite";
      import { LifecycleHooks } from "./src/orchestrator/lifecycle-hooks";
      const [dbPath, ...argv] = JSON.parse(process.argv[1]);
      const first = new Database(dbPath);
      const config = {onTaskDone: argv};
      const hooks = new LifecycleHooks(first, config);
      const event = {taskId: "42", attempt: 1, project: "ein", status: "done", text: "first"};
      try {
        first.transaction(() => {
          hooks.record({...event, taskId: "rolled-back"});
          throw new Error("rollback");
        })();
      } catch (error) {
        if (error.message !== "rollback") throw error;
      }
      hooks.record(event);
      await new Promise(resolve => setImmediate(resolve));
      first.close();
      using second = new Database(dbPath);
      const recovered = new LifecycleHooks(second, config);
      recovered.record({...event, text: "duplicate"});
      recovered.record({...event, attempt: 2, text: "second"});
      await new Promise(resolve => setImmediate(resolve));
    `, JSON.stringify([join(folder, "claims.sqlite"), ...template, "record", output,
      "{taskId}/{project}", "{text}", "{status}"])], {
      cwd: join(import.meta.dir, ".."), env: { HOME: folder, PATH: "", TMPDIR: folder },
      stdin: "ignore", stdout: "ignore", stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(readFileSync(output, "utf8").trim().split("\n").sort()).toEqual([
      '["42/ein","first","done"]', '["42/ein","second","done"]',
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
