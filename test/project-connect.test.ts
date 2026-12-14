import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { SessionRouting } from "../src/orchestrator/session-routing";
import { ReceiverState } from "../src/state";

const cli = join(import.meta.dir, "../src/cli.ts");
const original = {
  team: "TTEST", appId: "AEIN", ownerUser: "UOWNER", ownerDm: "DDM", botUser: "UBOT",
  watchChannels: ["COLD"], projects: { old: { path: "old-link", channels: ["COLD"] } },
  blockedUsers: ["UBLOCKED"], otherUserReplyRate: { COLD: 0.5 }, stateFile: "state.sqlite",
  botTokenFile: "bot.token", models: { codex: "custom" }, taskVerification: { enabled: true },
};
let root: string;
let configFile: string;
let project: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ein-project-connect-")));
  configFile = join(root, "config.json");
  project = join(root, "project with spaces");
  mkdirSync(project);
  mkdirSync(join(root, "old"));
  symlinkSync("old", join(root, "old-link"));
  writeFileSync(configFile, JSON.stringify(original, null, 4), { mode: 0o600 });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function connect(cwd: string, ...args: string[]) {
  return Bun.spawnSync([process.execPath, "--no-env-file", cli, "project", "connect", ...args, "--yes"], {
    cwd, env: { HOME: root, PATH: root, EIN_HOME: join(root, ".ein"), EIN_CONFIG: configFile },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5000,
  });
}

test("project connect preserves settings if the installed engine cannot validate the candidate", () => {
  const bin = join(root, ".ein", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "sniffer"), "#!/bin/sh\necho private-marker >&2\nexit 1\n", { mode: 0o700 });
  const before = readFileSync(configFile);
  const result = connect(project, "--id", "tracker", "--runner", "codex", "--channel", "CNEW");
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("Sniffer");
  expect(result.stderr.toString()).not.toContain("private-marker");
  expect(readFileSync(configFile)).toEqual(before);
});

test.each([
  { channel: "CNEW", text: "Review this repository", args: ["--channel", "CNEW"] },
  { channel: "DDM", text: "project:tracker Review this repository", args: [] },
  { channel: "COLD", text: "project:tracker Review this repository", args: [] },
])("project connect sends a request from $channel to the registered working directory", ({ channel, text, args }) => {
  const result = connect(project, "--id", "tracker", "--runner", "codex", ...args);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const config = loadConfig(configFile);
  const channels = args.length ? [channel] : [];
  expect(JSON.parse(readFileSync(configFile, "utf8"))).toMatchObject({
    ...original, runner: "codex", watchChannels: [...original.watchChannels, ...channels],
    projects: { ...original.projects, tracker: { path: project } },
  });
  expect(config.projects["tracker"]?.channels).toEqual(channels);
  const state = new ReceiverState(":memory:", config.team, config.botUser, "orchestrate");
  try {
    state.consume({ type: channel === "DDM" ? "message" : "app_mention", channel, ts: "1800000000.000001",
      user: config.ownerUser, text }, config);
    const [job] = state.jobs.ready();
    if (!job || !config.runner) throw new Error("The Slack request did not queue for orchestration");
    const neutral = join(root, "neutral");
    mkdirSync(neutral, { mode: 0o700 });
    const routing = new SessionRouting(state.jobs, config, config.runner, neutral);
    const target = routing.initial(job);
    expect(target.project).toBe("tracker");
    const request = routing.request(job, target, routing.reserve(job, target));
    expect(request).toMatchObject({
      role: "main", memoryScope: null,
      verification: channel === "CNEW" ? "delegate" : "plan",
    });
    expect(request.projects).toEqual(["tracker"]);
    routing.apply(job, target, request, { kind: "assign", project: "tracker",
      task: { goal: "Review the repository", mode: "read", checks: [{ path: "README.md" }], criteria: [] } });
    const assigned = state.jobs.get(job.id);
    if (!assigned) throw new Error("The project assignment was lost");
    expect(state.jobs.verification.claim(assigned)).toMatchObject({ cwd: project, runner: "codex" });
    const followUp = { ...job, text: "Continue the discussion" };
    const next = routing.initial(followUp);
    expect(next.project).toBe("tracker");
    expect(routing.request(followUp, next, routing.reserve(followUp, next))).toMatchObject({
      role: "main", verification: "delegate", projects: ["tracker"],
    });
    const legacy = new SessionRouting(state.jobs, { ...config, taskVerification: { enabled: false } }, config.runner, neutral);
    expect(legacy.reserve(followUp, legacy.initial(followUp))).toMatchObject({ cwd: project, runner: "codex" });
  } finally {
    state.close();
  }
});

test.each([
  { id: "old", folder: "project with spaces", channel: "CNEW" },
  { id: "tracker", folder: "old", channel: "CNEW" },
  { id: "tracker", folder: "project with spaces", channel: "COLD" },
])("project connect rejects a conflicting registration for $id in $folder on $channel", ({ id, folder, channel }) => {
  const before = readFileSync(configFile, "utf8");
  const result = connect(join(root, folder), "--id", id, "--runner", "codex", "--channel", channel);
  expect(result.exitCode).toBe(1);
  expect(readFileSync(configFile, "utf8")).toBe(before);
  const retry = connect(project, "--id", "tracker", "--runner", "codex", "--channel", "CNEW");
  expect(retry.exitCode, retry.stderr.toString()).toBe(0);
});
