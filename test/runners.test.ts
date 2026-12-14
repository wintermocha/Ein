import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeSessionUnreported, DeliveryAmbiguousError, HerdrRunner, RunnerError, type SessionRef } from "../src/herdr/runners";
import { createHarness } from "./fixtures/dispatch";
import { createRunTurn } from "../src/orchestrator/agent-turn";

// Only the herdr process boundary is simulated. Check the pane, native launch and accepted
// input as a CLI consumer sees them, including a pane disappearing between deliveries.
const herdr = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
const state = process.env.FAKE_STATE;
const data = JSON.parse(readFileSync(state, "utf8"));
const [flag, namespace, group, action, ...args] = process.argv.slice(2);
if (flag !== "--session" || namespace !== process.env.EXPECT_NAMESPACE) throw Error("Unexpected server");
if (process.env.EIN_APP_TOKEN || process.env.EIN_BOT_TOKEN || process.env.HOGU_APP_TOKEN ||
    process.env.HOGU_BOT_TOKEN || process.env.HERDR_SOCKET_PATH) throw Error("Inherited receiver context");
const option = name => args[args.indexOf(name) + 1];
const command = group + " " + action;
let result;
switch (command) {
  case "api snapshot":
    if (process.env.PEER && !existsSync(state + "." + process.env.PEER)) {
      writeFileSync(state + "." + process.env.PEER, "");
      const other = process.env.PEER === "a" ? "b" : "a";
      while (!existsSync(state + "." + other)) await Bun.sleep(10);
    }
    result = { snapshot: { workspaces: data.workspaces, tabs: data.tabs, panes: data.panes, agents: data.agents } };
    break;
  case "workspace create":
    appendFileSync(state + ".creates", option("--label") + "\n");
    data.workspaces.push({ workspace_id: "created-" + data.workspaces.length, label: option("--label") });
    result = { workspace: data.workspaces.at(-1) };
    break;
  case "tab create": {
    if (!data.workspaces.some(w => w.workspace_id === option("--workspace"))) throw Error("Missing workspace");
    const number = ++data.sequence;
    const tab = { tab_id: "t" + number, workspace_id: option("--workspace"), label: option("--label") };
    const pane = { pane_id: "p" + number, tab_id: tab.tab_id, cwd: option("--cwd") };
    const env = { ...process.env };
    for (let i = 0; i < args.length; i++) {
      if (args[i] !== "--env") continue;
      const assignment = args[++i];
      const split = assignment.indexOf("=");
      env[assignment.slice(0, split)] = assignment.slice(split + 1);
    }
    data.memory = [env.EIN_SNIFFER_DELEGATION, env.EIN_SNIFFER_EXPECT_PROJECT, env.EIN_HOME, env.EIN_CONFIG, env.EIN_SNIFFER_ENDPOINT, env.EIN_SNIFFER_TOKEN_FILE];
    data.tabs.push(tab); data.panes.push(pane);
    result = { root_pane: pane, tab };
    break;
  }
  case "agent start": {
    const kind = option("--kind"), target = option("--pane");
    if (!data.panes.some(pane => pane.pane_id === target)) throw Error("No such pane");
    const agent = { name: args[0], pane_id: target, agent: kind, agent_status: "idle", interactive_ready: true,
      reportsNativeId: !(data.suppressResumeReport && args.includes("resume")) };
    data.agents.push(agent);
    data.launches.push({ kind, target, nativeArgs: args.includes("--") ? args.slice(args.indexOf("--") + 1) : [] });
    result = { agent };
    break;
  }
  case "agent get": {
    const agent = data.agents.find(agent => agent.pane_id === args[0]);
    if (!agent) throw Error("No agent");
    const agent_status = data.busyReads > 0 ? "working" : data.status;
    if (data.busyReads > 0) {
      data.busyReads--;
      writeFileSync(state + ".working", "");
    }
    result = { agent: { ...agent, agent_status, agent_session: agent.reportsNativeId && data.nativeId ? { agent: agent.agent, kind: "id", value: data.nativeId } : null } };
    if (data.replaceAfterGet) agent.name = "other-live-agent";
    if (data.sessionAfterGet) data.nativeId = data.sessionAfterGet;
    break;
  }
  case "agent rename": {
    if (data.interruptRename) throw Error("Receiver interrupted");
    const agent = data.agents.find(a => a.pane_id === args[0]);
    if (!agent || agent.name) throw Error("No unnamed agent");
    agent.name = args[1];
    result = { agent };
    break;
  }
  case "agent prompt": {
    if (args.length !== 2 || args[1].startsWith("-")) throw Error("herdr expects one literal prompt argument");
    // Herdr accepts both bare pane IDs and names; a replacement keeps only the old pane ID.
    const target = data.agents.find(agent => agent.name === args[0] || agent.pane_id === args[0]);
    if (!target) throw Error("No bound agent");
    if (!args[1].startsWith("/rename ") && data.promptBarrier) await fetch(data.promptBarrier);
    data.messages.push([target.pane_id, args[1]]);
    if (data.disconnect) {
      writeFileSync(state, JSON.stringify(data));
      writeFileSync(state + ".disconnected", String(data.messages.length));
      process.exit(1);
    }
    if (args[1].startsWith("/rename ")) {
      if (target.agent !== "codex" || !data.renameNativeId) throw Error("Unexpected local rename");
      const pane = data.panes.find(pane => pane.pane_id === target.pane_id);
      const title = args[1].slice("/rename ".length);
      const db = new Database(join(process.env.CODEX_HOME, "state_5.sqlite"), { readwrite: true });
      if (data.paginated) db.query("INSERT INTO threads(id,name,title,cwd) VALUES(?,?,?,?)")
        .run(data.renameNativeId, title, "EIN_TURN first request", pane.cwd);
      else db.query("INSERT INTO threads(id,title,cwd) VALUES(?,?,?)").run(data.renameNativeId, title, pane.cwd);
      db.close();
      appendFileSync(join(process.env.CODEX_HOME, "session_index.jsonl"),
        JSON.stringify({ id: data.renameNativeId, thread_name: title, updated_at: new Date().toISOString() }) + "\n");
    }
    break;
  }
  case "pane process-info": {
    const agent = data.agents.find(a => a.pane_id === option("--pane"));
    const kind = data.shell || data.launchShell ? null : agent?.agent;
    if (agent) data.launchShell = false;
    const pid = kind ? data.foregroundPid ?? 8 : 7;
    if (data.replaceWriter) data.foregroundPid = pid + 1;
    const pane = data.panes.find(p => p.pane_id === option("--pane"));
    result = { process_info: { pane_id: option("--pane"), shell_pid: 7, foreground_process_group_id: pid,
      foreground_processes: [{ pid, name: kind ?? "zsh", cwd: data.foregroundCwd ?? pane?.cwd,
        argv: data.foregroundArgv ?? [kind ?? "zsh", ...(data.launches.at(-1)?.nativeArgs ?? [])] }] } };
    if (kind && agent.launcher) {
      result.process_info.foreground_process_group_id = 42;
      result.process_info.foreground_processes.push({ pid: 42, name: "sniffer", argv: agent.launcher });
    }
    break;
  }
  case "pane run": {
    data.paneRuns.push(args[1]);
    if (args[1].startsWith("exec ")) break;
    const pane = data.panes.find(p => p.pane_id === args[0]);
    const child = Bun.spawnSync(["/bin/sh", "-c", args[1]], { cwd: pane.cwd });
    if (child.exitCode !== 0) throw Error("Failed project launch");
    const { argv, binding } = JSON.parse(child.stdout.toString());
    const [bin, run, kind, separator, ...nativeArgs] = argv;
    if (run !== "run" || separator !== "--") throw Error("Unexpected Sniffer invocation");
    data.binding = binding;
    data.agents.push({ name: "", pane_id: pane.pane_id, agent: kind, agent_status: "idle",
      reportsNativeId: true, launcher: data.wrongLauncher ? [bin, "run", "other"] : argv });
    data.launches.push({ kind, target: pane.pane_id, nativeArgs });
    break;
  }
  default: throw Error("Unexpected command: " + command);
}
if (command !== "api snapshot") writeFileSync(state, JSON.stringify(data));
// Signal only after the state above is fully written, so a reader never sees a partial record.
if (command === "pane run") writeFileSync(state + ".pane-run", "");
if (result) console.log(JSON.stringify({ result }));
`;

type Data = {
  sequence: number; tabs: {tab_id: string; label: string; workspace_id: string}[];
  panes: {pane_id: string; tab_id: string; cwd: string}[];
  agents: {pane_id: string; name: string; agent: string; agent_status?: string;
    interactive_ready?: boolean; reportsNativeId?: boolean; agent_session?: {agent: string; kind: string; value: string}}[];
  launches: {kind: string; target: string; nativeArgs: string[]}[];
  replaceAfterGet?: boolean; sessionAfterGet?: string; renameNativeId?: string; suppressResumeReport?: boolean; shell?: boolean; disconnect?: boolean;
  promptBarrier?: string; paginated?: boolean; launchShell?: boolean; replaceWriter?: boolean; foregroundPid?: number; foregroundCwd?: string; foregroundArgv?: string[];
  workspaces: { workspace_id: string; label: string }[];
  memory?: string[];
  binding?: string[]; wrongLauncher?: boolean; interruptRename?: boolean;
  nativeId: string | null; busyReads: number; status: string; messages: string[][]; paneRuns: string[];
};
let dir: string;
let dataFile: string;
const nativeId = "03934533-6c50-4e61-a194-e386945a6841";
const signal = new AbortController().signal;
const nop = () => {};
function load(): Data { return JSON.parse(readFileSync(dataFile, "utf8")); }
function patch(fields: Partial<Data>) { writeFileSync(dataFile, JSON.stringify({ ...load(), ...fields })); }
type AdapterOptions = { readonly namespace?: string; readonly expectedNamespace?: string; readonly workspaceLabel?: string };
function adapter(installationId = "installation-a", options: AdapterOptions = { namespace: "runner-test" }) {
  const runnerOptions = { workspaceLabel: options.workspaceLabel, installationId, stateDir: dir, env: {
    PATH: dir, FAKE_STATE: dataFile, CODEX_HOME: join(dir, "codex-profile"),
    EIN_SNIFFER_DELEGATION: "assigned", EIN_SNIFFER_EXPECT_PROJECT: "previous",
    EIN_SNIFFER_ENDPOINT: "previous-endpoint", EIN_SNIFFER_TOKEN_FILE: "previous-token",
    EXPECT_NAMESPACE: options.expectedNamespace ?? options.namespace ?? "ein",
    HERDR_SOCKET_PATH: "/someone-elses-session", EIN_APP_TOKEN: "receiver-only",
    EIN_BOT_TOKEN: "receiver-only", HOGU_APP_TOKEN: "receiver-only", HOGU_BOT_TOKEN: "receiver-only",
  } };
  return options.namespace === undefined
    ? new HerdrRunner(runnerOptions)
    : new HerdrRunner({ ...runnerOptions, namespace: options.namespace });
}
function reservation(runner: "codex" | "claude" = "codex") {
  return { runner, id: "same-thread", cwd: join(dir, "project with spaces"), resultDir: join(dir, "turn results") } satisfies SessionRef;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-runner-test-"));
  mkdirSync(join(dir, "codex-profile"));
  mkdirSync(join(dir, "project with spaces"));
  mkdirSync(join(dir, "turn results"));
  dataFile = join(dir, "state.json");
  writeFileSync(dataFile, JSON.stringify({ sequence: 0, tabs: [], panes: [], agents: [], launches: [],
    nativeId, busyReads: 0, status: "idle", messages: [], workspaces: [{ workspace_id: "w1", label: "Ein" }], paneRuns: [] } satisfies Data));
  writeFileSync(join(dir, "herdr"), "#!" + process.execPath + "\n" + herdr, { mode: 0o700 });
  for (const runner of ["codex", "claude", "omo"])
    writeFileSync(join(dir, runner), "#!/bin/sh\nexit 98", { mode: 0o700 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a new reservation uses the Ein server, workspace and label without inherited Slack tokens", async () => {
  patch({ workspaces: [{ workspace_id: "unrelated", label: "Ein-other" }] });

  await adapter("installation-a", {}).ensure(reservation(), signal, nop);

  expect(load().workspaces.map(w => w.label)).toEqual(["Ein-other", "Ein"]);
  expect(load().tabs[0]?.workspace_id).toBe("created-1");
  expect(load().tabs[0]?.label).toMatch(/^ein-[0-9a-f]{26}$/u);
});

test("concurrent setup and reservations reuse exactly one named workspace and reject duplicate labels", async () => {
  const client = adapter("installation-a", { workspaceLabel: "Ein-A" });
  const program = `import { HerdrRunner } from "./src/herdr/runners";
    console.log(await new HerdrRunner({ workspaceLabel: "Ein-A" }).ensureWorkspace(process.cwd(), AbortSignal.timeout(4000)));`;
  const ids = await Promise.all(["a", "b"].map(async peer => {
    const child = Bun.spawn([process.execPath, "-e", program], {
      env: { PATH: dir, FAKE_STATE: dataFile, EXPECT_NAMESPACE: "ein", PEER: peer },
      stdout: "pipe", stderr: "inherit", timeout: 4500,
    });
    expect(await child.exited).toBe(0);
    return (await new Response(child.stdout).text()).trim();
  }));
  expect(ids).toEqual(["created-1", "created-1"]);
  expect(readFileSync(dataFile + ".creates", "utf8")).toBe("Ein-A\n");
  await client.ensure(reservation(), signal, nop);
  expect(load().tabs.map(tab => tab.workspace_id)).toEqual(["created-1"]);
  patch({ workspaces: [...load().workspaces, { workspace_id: "duplicate", label: "Ein-A" }] });
  await expect(client.ensure({ ...reservation(), id: "next" }, signal, nop)).rejects.toThrow("ambiguous workspace");
  expect(load().tabs).toHaveLength(1);
});

test("a project pane inherits the assigned binding and a neutral pane clears ambient authority", async () => {
  const runner = adapter();
  const binding = {
    EIN_HOME: join(dir, "custom home"), EIN_CONFIG: join(dir, "custom registry"),
    EIN_SNIFFER_EXPECT_PROJECT: "ein", EIN_SNIFFER_DELEGATION: "assigned",
  } as const;
  await runner.ensure(reservation(), signal, nop, binding);
  expect(load().memory).toEqual(["assigned", "ein", binding.EIN_HOME, binding.EIN_CONFIG, "", ""]);

  await runner.ensure({ ...reservation(), id: "neutral" }, signal, nop);
  expect(load().memory?.slice(0, 2)).toEqual(["none", ""]);
  expect(load().paneRuns).toEqual([]);
});

function installProjectLauncher() {
  const home = join(realpathSync(dir), "Ein's home");
  mkdirSync(join(home, "bin"), { recursive: true });
  writeFileSync(join(home, "bin", "sniffer"), `#!${process.execPath}
    const env = process.env;
    console.log(JSON.stringify({ argv: process.argv.slice(1), binding: [
      env.EIN_HOME, env.EIN_CONFIG, env.EIN_SNIFFER_EXPECT_PROJECT, env.EIN_SNIFFER_DELEGATION,
      env.EIN_SNIFFER_ENDPOINT, env.EIN_SNIFFER_TOKEN_FILE,
    ] }));
  `, { mode: 0o700 });
  return { EIN_HOME: home, EIN_CONFIG: join(dir, "registry $HOME"), EIN_SNIFFER_EXPECT_PROJECT: "ein",
    EIN_SNIFFER_DELEGATION: "assigned" } as const;
}

test.each(["codex", "claude"] as const)("project %s starts and resumes through ein run and reuses its live pane", async kind => {
  const binding = installProjectLauncher();
  const runner = adapter();
  const ref = reservation(kind);
  const first = await runner.ensure(ref, signal, nop, binding);
  expect(first.nativeId).toBe(nativeId);
  expect(await runner.ensure(first, signal, nop, binding)).toEqual(first);
  await runner.prompt(first, "follow-up", signal);
  expect(load().messages).toEqual([["p1", "follow-up"]]);
  expect(load().binding).toEqual([binding.EIN_HOME, binding.EIN_CONFIG, "ein", "assigned", "", ""]);
  patch({ tabs: [], panes: [], agents: [] });
  const resumed = await runner.ensure(first, signal, nop, binding);
  expect(resumed).toMatchObject({ paneId: "p2", nativeId });
  const settings = join(dir, load().tabs[0]!.label + ".claude-settings.json");
  const output = kind === "codex" ? ["--add-dir", ref.resultDir] : ["--settings", settings];
  const prefix = kind === "codex" ? ["--no-daemon"] : [];
  expect(load().launches).toEqual([
    { kind, target: "p1", nativeArgs: [...prefix, "--model", kind === "codex" ? "gpt-6.2-astra" : "claude-opus-5-5", ...output] },
    { kind, target: "p2", nativeArgs: [...prefix, kind === "codex" ? "resume" : "--resume", nativeId, ...output] },
  ]);
  expect(load().paneRuns).toHaveLength(2);
});

test("a different foreground launcher cannot take the assigned name or receive input", async () => {
  const binding = installProjectLauncher();
  patch({ wrongLauncher: true });
  await expect(adapter().ensure(reservation(), signal, nop, binding)).rejects.toThrow("verify the project launcher");
  expect(load().agents[0]?.name).toBe("");
  expect(load().messages).toEqual([]);
});

test("only the matching project can finish an interrupted launch without a second command", async () => {
  const binding = installProjectLauncher();
  let saved: SessionRef = reservation();
  patch({ interruptRename: true });
  await expect(adapter().ensure(saved, signal, ref => { saved = ref; }, binding)).rejects.toThrow("agent rename");
  expect(saved.paneId).toBe("p1");
  patch({ interruptRename: false });
  await expect(adapter().ensure(saved, signal, nop, { ...binding, EIN_SNIFFER_EXPECT_PROJECT: "other" }))
    .rejects.toThrow("pending project launch");
  expect(load().agents[0]?.name).toBe("");
  expect(await adapter().ensure(saved, signal, nop, binding)).toMatchObject({ paneId: "p1", nativeId });
  expect(load().paneRuns).toHaveLength(1);
  expect(load().messages).toHaveLength(0);
  expect(readdirSync(dir).filter(name => name.endsWith(".launch"))).toHaveLength(0);
});

test("an exact persisted legacy ID resolves its prior namespace and label", async () => {
  const id = "hogu-" + "a".repeat(32);
  const label = "hogu-" + createHash("sha256")
    .update(JSON.stringify([dir, "installation-a", id])).digest("hex").slice(0, 26);
  const ref = { ...reservation(), id, paneId: "p-old", nativeId };
  patch({
    workspaces: [{ workspace_id: "old", label: "Personal" }],
    tabs: [{ tab_id: "t-old", workspace_id: "old", label }],
    panes: [{ pane_id: "p-old", tab_id: "t-old", cwd: ref.cwd }],
    agents: [{ pane_id: "p-old", name: label, agent: "codex", agent_status: "idle",
      interactive_ready: true, reportsNativeId: true }],
  });

  const resumed = await adapter("installation-a", { expectedNamespace: "hogu" }).ensure(ref, signal, nop);

  expect(resumed).toEqual(ref);
  const client = adapter("installation-a", { expectedNamespace: "hogu" });
  await client.prompt(resumed, "legacy follow-up", signal);
  expect(load().messages).toEqual([["p-old", "legacy follow-up"]]);
  expect(load().launches).toEqual([]);
  patch({ agents: [] });
  await expect(client.ensure({ ...reservation(), id, nativeId }, signal, nop)).rejects.toThrow("outside");
  await expect(client.ensure({ ...reservation(), id, paneId: "p-old" }, signal, nop)).rejects.toThrow("outside");
  expect(await client.ensure(ref, signal, nop)).toEqual(ref);
  expect(load().launches).toEqual([{ kind: "codex", target: "p-old", nativeArgs: ["--no-daemon", "resume", nativeId, "--add-dir", ref.resultDir] }]);
});

test.each([
  ["ein", "ein-" + "b".repeat(32)],
  ["hogu", "hogu-" + "b".repeat(32)],
] as const)("a persisted %s OMO file resumes through its exact socket path", async (brand, id) => {
  const label = brand + "-" + createHash("sha256")
    .update(JSON.stringify([dir, "installation-a", id])).digest("hex").slice(0, 26);
  const ref = { ...reservation(), runner: "omo", id, paneId: "p-old", nativeId } satisfies SessionRef;
  const file = join(dir, label + ".jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: nativeId, cwd: ref.cwd }) + "\n");

  // Cancel once the fake herdr signals the recorded resume command, not after a fixed delay that load can outrun.
  const stop = new AbortController();
  const stallGuard = AbortSignal.timeout(15_000);
  let settled = false;
  const outcome = adapter("installation-a", { expectedNamespace: brand })
    .ensure(ref, AbortSignal.any([stop.signal, stallGuard]), nop)
    .then(() => { settled = true; return "resolved"; }, (error: unknown) => { settled = true; return error; });
  const ran = dataFile + ".pane-run";
  for (let i = 0; i < 1500 && !existsSync(ran) && !settled; i++) await Bun.sleep(10);
  expect(settled).toBe(false);
  expect(existsSync(ran)).toBe(true);
  stop.abort();
  // Only the manual cancel may end it: another failure is not an AbortError, and the stall guard never fired.
  expect(await outcome).toMatchObject({ name: "AbortError" });
  expect(stallGuard.aborted).toBe(false);

  const command = load().paneRuns[0];
  expect(command).toContain(file);
  expect(command).toContain(join("/tmp", `${brand}-rpc-${process.getuid?.()}`));
}, 20_000);

test.each(["codex", "claude"] as const)("%s resumes the exact saved native conversation after its pane disappears", async kind => {
  const ref = reservation(kind);
  const updates: SessionRef[] = [];
  const first = await adapter().ensure(ref, signal, update => updates.push(update));
  expect(updates.map(update => [update.paneId, update.nativeId])).toEqual([["p1", undefined], ["p1", nativeId]]);
  patch({ tabs: [], panes: [], agents: [] });
  const resumed = await adapter().ensure(first, signal, nop);
  expect(resumed.paneId).toBe("p2");
  expect(load().panes.map(pane => pane.cwd)).toEqual([ref.cwd]);
  // Claude would hold an --add-dir folder behind a trust dialog; its settings grant opens none.
  const settings = join(dir, readdirSync(dir).find(name => name.endsWith(".claude-settings.json")) ?? "missing");
  const resultArgs = kind === "codex" ? ["--add-dir", ref.resultDir] : ["--settings", settings];
  const prefix = kind === "codex" ? ["--no-daemon"] : [];
  expect(load().launches).toEqual([
    { kind, target: "p1", nativeArgs: [...prefix, "--model", kind === "codex" ? "gpt-6.2-astra" : "claude-opus-5-5", ...resultArgs] },
    { kind, target: "p2", nativeArgs: [...prefix, kind === "codex" ? "resume" : "--resume", nativeId, ...resultArgs] },
  ]);
  if (kind === "claude") {
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ permissions: { additionalDirectories: [ref.resultDir] } });
    expect(statSync(settings).mode & 0o777).toBe(0o600);
  }
});

test("Claude without herdr's native session report never receives typed input", async () => {
  const client = adapter();
  const { nativeId: _, ...unverified } = await client.ensure(reservation("claude"), signal, nop);
  // Without the herdr Claude hook the pane may already hold another conversation, e.g. after /clear.
  patch({ nativeId: null });
  await expect(client.prompt(unverified, "follow-up", signal)).rejects.toThrow(claudeSessionUnreported);
  await expect(client.ensure(unverified, signal, nop)).rejects.toThrow(claudeSessionUnreported);
  expect(load().messages).toEqual([]);
  expect(load().launches).toHaveLength(1);
});

test("a cleared project Claude conversation is a session identity change, not a pending launch", async () => {
  const binding = installProjectLauncher();
  const client = adapter();
  const first = await client.ensure(reservation("claude"), signal, nop, binding);
  const cleared = crypto.randomUUID();
  // herdr reports the new conversation and drops the agent name after /clear.
  patch({ nativeId: cleared, agents: load().agents.map(agent => ({ ...agent, name: "",
    agent_session: { agent: "claude", kind: "id", value: cleared } })) });
  await expect(client.ensure(first, signal, nop, binding)).rejects.toThrow("Native session identity could not be verified.");
  expect(load().messages).toEqual([]);
  expect(load().paneRuns).toHaveLength(1);
});

function enableNamedCodex(cwd: string) {
  const profile = join(dir, "codex-profile");
  const decoy = crypto.randomUUID();
  const db = new Database(join(profile, "state_5.sqlite"), { create: true });
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT NOT NULL)");
  db.query("INSERT INTO threads VALUES (?,?,?)").run(decoy, "another-codex-chat", cwd);
  db.close();
  writeFileSync(join(profile, "session_index.jsonl"), JSON.stringify({
    id: decoy, thread_name: "another-codex-chat", updated_at: "2099-03-30T00:00:00Z",
  }) + "\n");
  patch({ nativeId: null, renameNativeId: nativeId });
}

test("Codex recovers the named conversation from its profile and resumes by exact UUID after pane loss", async () => {
  const ref = reservation();
  enableNamedCodex(ref.cwd);
  const client = adapter();
  const first = await client.ensure(ref, signal, nop);
  expect(first.nativeId).toBe(nativeId);
  const name = load().agents[0]?.name;
  expect(load().messages).toEqual([["p1", "/rename " + name]]);
  patch({ tabs: [], panes: [], agents: [], nativeId });
  const resumed = await adapter().ensure(first, signal, nop);
  await adapter().prompt(resumed, "same conversation", signal);
  expect(load().launches.at(-1)?.nativeArgs).toEqual(["--no-daemon", "resume", nativeId, "--add-dir", ref.resultDir]);
  expect(load().messages).toEqual([["p1", "/rename " + name], ["p2", "same conversation"]]);
});

test("a dedicated Codex can resume a paginated thread without a herdr session report", async () => {
  const ref = reservation();
  enableNamedCodex(ref.cwd);
  const profile = join(dir, "codex-profile");
  const locks = join(profile, "thread-writer-locks");
  mkdirSync(locks);
  using db = new Database(join(profile, "state_5.sqlite"));
  db.exec("ALTER TABLE threads ADD COLUMN name TEXT");
  patch({ paginated: true, foregroundPid: process.pid });
  let saved: SessionRef = ref;
  const first = await adapter().ensure(ref, signal, update => { saved = update; });
  expect(first.nativeId).toBe(nativeId);
  expect(saved).toEqual(first);
  const other = openSync(join(locks, crypto.randomUUID() + ".lock"), "wx", 0o600);
  try { await expect(adapter().prompt(first, "wrong conversation", signal)).rejects.toThrow("identity"); }
  finally { closeSync(other); }

  // The test process supplies the open writer descriptor of the fixture's foreground PID.
  const writer = openSync(join(locks, nativeId + ".lock"), "wx", 0o600);
  try {
    const client = adapter();
    await client.prompt(first, "first turn", signal);
    patch({ tabs: [], panes: [], agents: [], launchShell: true });
    const resumed = await client.ensure(saved, signal, nop);
    expect(load().launchShell).toBe(false);
    expect(resumed).toMatchObject({ paneId: "p2", nativeId });
    await client.prompt(resumed, "same conversation", signal);
    expect(load().launches.at(-1)?.nativeArgs).toEqual(["--no-daemon", "resume", nativeId, "--add-dir", ref.resultDir]);
    expect(load().messages.slice(1)).toEqual([["p1", "first turn"], ["p2", "same conversation"]]);
    const denied = (session = resumed) => expect(client.prompt(session, "must not reach a pane", signal)).rejects.toThrow("identity");
    await denied({ ...resumed, requireLiveSession: true });
    patch({ replaceWriter: true });
    await denied();
    patch({ replaceWriter: false, foregroundPid: process.pid, foregroundArgv: ["codex", "resume", nativeId] });
    await denied();
    patch({ foregroundArgv: ["codex", "--no-daemon", "resume", crypto.randomUUID()] });
    await denied();
    patch({ foregroundArgv: ["codex", "--no-daemon", "resume", nativeId], foregroundCwd: dir });
    await denied();
    patch({ foregroundCwd: ref.cwd });
    const second = openSync(join(locks, crypto.randomUUID() + ".lock"), "wx", 0o600);
    try { await denied(); }
    finally { closeSync(second); }
    db.query("UPDATE threads SET cwd=? WHERE id=?").run(dir, nativeId);
    await denied();
    db.query("UPDATE threads SET cwd=? WHERE id=?").run(ref.cwd, nativeId);
    expect(load().messages).toHaveLength(3);
  } finally { closeSync(writer); }
  await expect(adapter().prompt({ ...first, paneId: "p2" }, "no live writer", signal)).rejects.toThrow("identity");
  expect(load().messages).toHaveLength(3);
}, 10_000);

test("a rejected Codex identification rename leaves the live pane usable for a turn", async () => {
  const ref = reservation();
  enableNamedCodex(ref.cwd);
  patch({ renameNativeId: "" });
  const client = adapter();

  const ensured = await client.ensure(ref, signal, nop);

  expect(ensured.nativeId).toBeUndefined();
  await client.prompt(ensured, "first turn", signal);
  expect(load().messages).toEqual([["p1", "first turn"]]);
});

test("cancellation during native prompt submission preserves the abort reason", async () => {
  const client = adapter();
  const ref = await client.ensure(reservation(), signal, nop);
  const stop = new AbortController();
  const reason = new DOMException("cancelled during native submission", "AbortError");
  using barrier = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      stop.abort(reason);
      return new Response();
    },
  });
  patch({ promptBarrier: barrier.url.href });

  await expect(client.prompt(ref, "cancel this turn", stop.signal)).rejects.toBe(reason);
});

test.each([
  ["cancellation", 200, undefined],
  ["rejected admission", 409, RunnerError],
  ["lost admission confirmation", 503, DeliveryAmbiguousError],
] as const)("OMO prompt distinguishes %s from other submission outcomes", async (outcome, status, failure) => {
  const ref = { ...reservation(), runner: "omo", paneId: "p1", nativeId } satisfies SessionRef;
  const socketDir = join("/tmp", `ein-rpc-${process.getuid?.()}`);
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  const socketName = createHash("sha256")
    .update(JSON.stringify([dir, "runner-test", ref.id, ref.paneId])).digest("hex").slice(0, 32);
  const socket = join(socketDir, socketName + ".sock");
  const stop = new AbortController();
  const reason = new DOMException("cancelled during OMO admission", "AbortError");
  const bridge = Bun.serve({
    unix: socket,
    async fetch(request) {
      await request.text();
      if (outcome === "cancellation") stop.abort(reason);
      return new Response(null, { status });
    },
  });
  try {
    const submission = adapter().prompt(ref, "example turn", stop.signal);
    if (failure) await expect(submission).rejects.toBeInstanceOf(failure);
    else await expect(submission).rejects.toBe(reason);
  } finally {
    await bridge.stop(true);
    rmSync(socket, { force: true });
  }
});

test.each(["gone", "moved"] as const)("ensure cannot restart a resend when its original pane is %s", async condition => {
  const client = adapter();
  const original = await client.ensure(reservation(), signal, nop);
  const { panes, launches } = load();
  const replacement = condition === "gone" ? [] : panes.map(pane => ({ ...pane, pane_id: "p2" }));
  patch({ agents: [], panes: replacement, ...(condition === "gone" ? { tabs: [] } : {}) });

  await expect(client.ensure({ ...original, requireLiveSession: true }, signal, nop))
    .rejects.toBeInstanceOf(RunnerError);
  expect(load().panes).toEqual(replacement);
  expect(load().launches).toEqual(launches);
});

test("ensure cannot cold-resume a saved OMO conversation from a shell during resend", async () => {
  const client = adapter();
  const original = await client.ensure(reservation(), signal, nop);
  const { tabs } = load();
  const tab = tabs[0];
  if (!tab) throw new Error("Missing reserved tab");
  writeFileSync(join(dir, tab.label + ".jsonl"), JSON.stringify({
    type: "session", id: nativeId, cwd: original.cwd,
  }) + "\n");
  patch({ agents: [], shell: true });
  const resend = { ...original, runner: "omo", requireLiveSession: true } satisfies SessionRef;

  await expect(client.ensure(resend, signal, nop)).rejects.toThrow("OMO bridge could not verify the session.");
  expect(load().paneRuns).toEqual([]);
});

test("old Codex metadata cannot authorize a cold resume or its retry without a live identity report", async () => {
  const ref = reservation();
  enableNamedCodex(ref.cwd);
  const initial = await adapter().ensure(ref, signal, nop);
  expect(initial.nativeId).toBe(nativeId);
  const initialMessages = load().messages;
  patch({ tabs: [], panes: [], agents: [], nativeId, suppressResumeReport: true });

  let persisted = initial;
  const deliver = async () => {
    const client = adapter();
    const session = await client.ensure(persisted, signal, next => { persisted = next; });
    await client.prompt(session, "follow-up", signal);
  };
  await expect(deliver()).rejects.toThrow("identity could not be verified");
  expect(persisted.paneId).toBe("p2");
  await expect(deliver()).rejects.toThrow("identity could not be verified");
  expect(load().messages).toEqual(initialMessages);
  expect(load().launches).toHaveLength(2);
}, 8_000);

test("a manual resend cannot use a matching disk index instead of a live Codex identity", async () => {
  const ref = reservation();
  enableNamedCodex(ref.cwd);
  const client = adapter();
  const original = await client.ensure(ref, signal, nop);
  const messages = load().messages;
  const resend = { ...original, requireLiveSession: true as const };
  await expect(client.prompt(resend, "manual resend", signal)).rejects.toThrow("identity");
  expect(load().messages).toEqual(messages);
});

test("a manual resend never types into a replacement native session with the same pane and agent name", async () => {
  const client = adapter();
  const original = await client.ensure(reservation(), signal, nop);
  expect(original.nativeId).toBe(nativeId);
  const replacement = crypto.randomUUID();
  const resend = await client.ensure({ ...original, requireLiveSession: true }, signal, nop);
  patch({ sessionAfterGet: replacement });
  await expect(client.prompt(resend, "manual resend", signal)).rejects.toThrow();
  expect(load().nativeId).toBe(replacement);
  expect(load().messages).toEqual([]);
});

test("a new pane occupant cannot receive input if the old agent exits between verification and submit", async () => {
  const client = adapter();
  const ref = await client.ensure(reservation(), signal, nop);
  patch({ replaceAfterGet: true });
  await expect(client.prompt(ref, "belongs to first agent", signal)).rejects.toThrow();
  expect(load().messages).toEqual([]);
});

test("a shell in the foreground receives nothing despite stale idle agent metadata", async () => {
  const client = adapter();
  const ref = await client.ensure(reservation(), signal, nop);
  patch({ shell: true });
  await expect(client.prompt(ref, "not a shell command", signal)).rejects.toThrow("foreground");
  expect(load().messages).toEqual([]);
});

test("two installations sharing a herdr server keep the same logical ID on separate panes", async () => {
  const ref = reservation();
  const first = await adapter().ensure(ref, signal, nop);
  const other = await adapter("installation-b").ensure(ref, signal, nop);
  const reconnected = await adapter().ensure(first, signal, nop);
  expect(other.paneId).not.toBe(first.paneId);
  expect(reconnected.paneId).toBe(first.paneId);
  expect(load().launches).toHaveLength(2);
  patch({ panes: load().panes.map(pane => ({ ...pane, cwd: dir })) });
  await expect(adapter().ensure(first, signal, nop)).rejects.toThrow("directory");
});

test("native identity may arrive after the first result and capture only trusts the current bound agent", async () => {
  patch({ nativeId: null });
  const ref = await adapter().ensure(reservation(), signal, nop);
  expect(ref.nativeId).toBeUndefined();
  patch({ nativeId, status: "working" });
  expect(await adapter().capture(ref, signal)).toEqual({ ...ref, nativeId });
  patch({ agents: load().agents.map(agent => ({ ...agent, name: "foreign-session" })) });
  expect(await adapter().capture(ref, signal)).toBeUndefined();
  expect(load().launches).toHaveLength(1);
});

test("a lost pane without a verified native ID holds the job without opening another agent", async () => {
  patch({ nativeId: null });
  const ref = await adapter().ensure(reservation(), signal, nop);
  patch({ tabs: [], panes: [], agents: [] });
  await expect(adapter().ensure(ref, signal, nop)).rejects.toThrow("native session ID");
  expect(load().launches).toHaveLength(1);
  expect(load().panes).toHaveLength(0);
});

test("a health probe distinguishes a waiting, replaced and vanished worker without relaunching it", async () => {
  const client = adapter();
  const ref = await client.ensure(reservation(), signal, nop);
  const [agent] = load().agents;
  if (!agent) throw new Error("missing fixture agent");
  patch({ agents: [{ ...agent, agent_status: "blocked" }] });
  expect(await client.probe(ref, signal)).toBe("blocked");
  patch({ agents: [{ ...agent, agent_status: "working" }] });
  expect(await client.probe(ref, signal)).toBe("present");
  patch({ agents: [{ ...agent, agent_status: "unknown" }] });
  expect(await client.probe(ref, signal)).toBe("unknown");
  const renamed = { ...agent, name: "different-name" };
  patch({ agents: [renamed] });
  expect(await client.probe(ref, signal)).toBe("unknown");
  patch({ agents: [{ ...renamed, agent_session: { agent: "codex", kind: "id", value: nativeId } }] });
  expect(await client.probe(ref, signal)).toBe("present");
  patch({ agents: [{ ...agent, agent_session: { agent: "codex", kind: "id", value: crypto.randomUUID() } }] });
  expect(await client.probe(ref, signal)).toBe("gone");
  patch({ agents: [] });
  expect(await client.probe(ref, signal)).toBe("gone");
  patch({ panes: [] });
  expect(await client.probe(ref, signal)).toBe("gone");
  expect(load().launches).toHaveLength(1);
  expect(load().messages).toEqual([]);
});

test("a working pane settles before one prompt with literal multiline content is delivered", async () => {
  const client = adapter();
  const ref = await client.ensure(reservation(), signal, nop);
  patch({ busyReads: 2 });
  const message = "A 'quoted' project and a backslash \\\n두 번째 줄";
  await client.prompt(ref, message, signal);
  expect(load().busyReads).toBe(0);
  expect(load().messages).toEqual([["p1", message]]);
});

test("jobs queued for a working main pane drain in order after the old 30s deadline", async () => {
  const client = adapter();
  patch({ busyReads: 2, status: "done" });
  const now = Date.now.bind(Date);
  const clock = spyOn(Date, "now").mockImplementation(() => now() + (existsSync(dataFile + ".working") ? 31_000 : 0));
  const h = createHarness(async (request, stop, update) => {
    const ref = await client.ensure(request.session, stop, update);
    await client.prompt(ref, `job ${request.jobId}`, stop);
    return { kind: "reply", text: "ok" };
  }, { runner: "codex" });
  try {
    h.send("first");
    h.send("second");
    await h.dispatcher.idle();
    expect(load().messages).toEqual([["p1", "job 1"], ["p1", "job 2"]]);
  } finally {
    clock.mockRestore();
    await h.close();
  }
});

test("a disconnect after typing holds the shared session without appending the next job", async () => {
  patch({ disconnect: true });
  const now = Date.now.bind(Date);
  const receipt = dataFile + ".disconnected";
  const clock = spyOn(Date, "now").mockImplementation(() => now() + (existsSync(receipt) ? 60_000 * Number(readFileSync(receipt, "utf8")) : 0));
  const h = createHarness(createRunTurn(adapter(), join(dir, "turns"), { timeoutMs: 30_000, readThread: async () => [] }), { runner: "codex" });
  try {
    h.send("first");
    h.send("second");
    await h.dispatcher.idle();
    expect(h.state.jobs.get(1)).toMatchObject({ status: "held", reason: "DELIVERY-AMBIGUOUS" });
    expect(h.state.jobs.get(2)?.status).toBe("queued");
    expect(load().messages).toHaveLength(1);
  } finally {
    clock.mockRestore();
    await h.close();
  }
});

test("blocked, mismatched and cancelled sessions never receive a prompt", async () => {
  const client = adapter();
  const ref = await client.ensure(reservation(), signal, nop);
  patch({ status: "blocked" });
  await expect(client.prompt(ref, "blocked", signal)).rejects.toThrow("not ready");
  patch({ status: "idle", nativeId: crypto.randomUUID() });
  await expect(client.prompt(ref, "different conversation", signal)).rejects.toThrow("identity");
  patch({ nativeId, busyReads: 25 });
  await expect(client.prompt(ref, "cancelled", AbortSignal.timeout(100))).rejects.toThrow();
  expect(load().messages).toEqual([]);
});

test("a missing recorded runner is reported even if the other runner is installed", async () => {
  rmSync(join(dir, "claude"));
  await expect(adapter().ensure(reservation("claude"), signal, nop)).rejects.toThrow("Missing executable on PATH: claude");
  expect(load().launches).toEqual([]);
});
