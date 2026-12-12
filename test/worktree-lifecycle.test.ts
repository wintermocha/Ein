import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withWorkspaceLock } from "../src/herdr/herdr-workspace-lock";

const cli = join(import.meta.dir, "../src/cli.ts");
const workspaceModule = join(import.meta.dir, "../src/orchestrator/task-workspace.ts");
const day = 86_400_000;

function repository() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ein-worktree-lifecycle-")));
  const cwd = join(home, "repo");
  const bin = join(home, "bin");
  const config = join(home, "config.json");
  const stateFile = join(home, "state.sqlite");
  const env = {
    PATH: bin + ":/usr/bin:/bin", HOME: home, EIN_HOME: join(home, "ein"), EIN_CONFIG: config,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.test", GIT_COMMITTER_EMAIL: "fixture@example.test",
  };
  const tree = (id: string) => join(env.EIN_HOME, "task-worktrees", id);
  const git = (args: string[], directory = cwd) => execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trimEnd();
  const spawn = (args: string[]) => Bun.spawn([process.execPath, "--no-env-file", ...args], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
  });
  const result = async (child: ReturnType<typeof spawn>) => {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };
  const ein = (args: string[], bunFlags: string[] = []) => result(spawn([...bunFlags, cli, ...args]));
  const settings = (taskWorktrees: object, extra: object = {}) => writeFileSync(config, JSON.stringify({
    team: "TTEST", appId: "ATEST", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [], stateFile, taskWorktrees, ...extra,
  }));
  const task = async (goal = "noop", bunFlags: string[] = []) =>
    ein(["task", "--runner", "claude", "--worktree", goal], bunFlags);
  const add = async () => {
    const response = await task();
    expect(response.code, response.err).toBe(0);
    return response.out.trim();
  };
  const age = (id: string, days: number) => {
    const at = new Date(Date.now() - days * day);
    utimesSync(tree(id) + ".owner", at, at);
  };
  // Simulates a worktree created before owner records existed, last touched `days` ago.
  const legacy = (id: string, days: number) => {
    rmSync(tree(id) + ".owner", { force: true });
    const at = new Date(Date.now() - days * day);
    const admin = git(["rev-parse", "--absolute-git-dir"], tree(id));
    for (const path of [tree(id), join(admin, "HEAD"), join(admin, "index"), join(admin, "logs", "HEAD")])
      if (existsSync(path)) utimesSync(path, at, at);
  };
  mkdirSync(bin);
  mkdirSync(cwd);
  git(["init", "-qb", "primary"]);
  git(["config", "user.name", "Fixture"]);
  git(["config", "user.email", "fixture@example.test"]);
  writeFileSync(join(cwd, "source"), "base");
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n.cache/\n");
  git(["add", "."]);
  git(["commit", "-qm", "base"]);
  execFileSync(process.execPath, ["--no-env-file", cli, "orchestration", "enable", "claude"], { cwd, env });
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
import { basename } from "node:path";
const task = await Bun.stdin.text();
if (task === "test") {
  const check = Bun.spawn([${JSON.stringify(process.execPath)}, "check.ts"], { stdout: "inherit", stderr: "inherit" });
  process.exit(await check.exited);
}
if (task === "wait") {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  console.error("READY " + basename(process.cwd()));
}
console.log(basename(process.cwd()));
`, { mode: 0o700 });
  return { home, cwd, stateFile, git, tree, spawn, result, ein, settings, task, add, age, legacy,
    [Symbol.dispose]: () => rmSync(home, { recursive: true, force: true }) };
}

function localDependencies(cwd: string) {
  const pkg = join(cwd, "node_modules", "fixture");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "index.js"), "export default 'already installed';");
  symlinkSync("fixture", join(cwd, "node_modules", "alias"));
  mkdirSync(join(cwd, ".cache", "build"), { recursive: true });
  writeFileSync(join(cwd, ".cache", "build", "marker"), "cached");
  writeFileSync(join(cwd, "check.ts"), `import installed from "alias";
if (installed !== "already installed" || await Bun.file(".cache/build/marker").text() !== "cached") process.exit(2);
await Bun.write("node_modules/fixture/index.js", "modified in worktree");
console.log("ready");`);
}

test.skipIf(process.platform !== "darwin")("an APFS worktree runs a child check without reinstalling or mutating parent dependencies", async () => {
  using repo = repository();
  localDependencies(repo.cwd);
  repo.git(["add", "check.ts"]);
  repo.git(["commit", "-qm", "check"]);
  repo.settings({ dependencyDirs: ["node_modules", ".cache/build"] });

  const response = await repo.task("test");

  expect(response.code, response.err).toBe(0);
  expect(response.out.trim()).toBe("ready");
  expect(readFileSync(join(repo.cwd, "node_modules", "fixture", "index.js"), "utf8")).toContain("already installed");
});

test("ein task --worktree does not clone configured receiver state or token files found in a dependency directory", async () => {
  using repo = repository();
  localDependencies(repo.cwd);
  const stateFile = join(repo.cwd, ".cache", "build", "state.sqlite");
  const botTokenFile = join(repo.cwd, ".cache", "build", "bot-token");
  writeFileSync(stateFile, "state");
  writeFileSync(botTokenFile, "xoxb-fixture");
  repo.settings({ dependencyDirs: [".cache/build"], fallbackCopy: true }, { stateFile, botTokenFile });

  const response = await repo.task();

  expect(response.code, response.err).toBe(0);
  const copied = join(repo.tree(response.out.trim()), ".cache", "build");
  expect(readFileSync(join(copied, "marker"), "utf8")).toBe("cached");
  expect(existsSync(join(copied, "state.sqlite"))).toBe(false);
  expect(existsSync(join(copied, "bot-token"))).toBe(false);
});

test("ein task --worktree reads a config without Slack settings and resolves private paths beside it", async () => {
  using repo = repository();
  localDependencies(repo.cwd);
  writeFileSync(join(repo.cwd, ".cache", "build", "state.sqlite"), "state");
  writeFileSync(join(repo.cwd, ".cache", "build", "bot-token"), "xoxb-fixture");
  writeFileSync(join(repo.home, "config.json"), JSON.stringify({
    taskWorktrees: { dependencyDirs: [".cache/build"], fallbackCopy: true },
    stateFile: "repo/.cache/build/state.sqlite", botTokenFile: "repo/.cache/build/bot-token",
  }));

  const response = await repo.task();

  expect(response.code, response.err).toBe(0);
  const copied = join(repo.tree(response.out.trim()), ".cache", "build");
  expect(readFileSync(join(copied, "marker"), "utf8")).toBe("cached");
  expect(existsSync(join(copied, "state.sqlite"))).toBe(false);
  expect(existsSync(join(copied, "bot-token"))).toBe(false);
});

test.each([false, true])("without APFS, copying existing dependencies is opt-in (fallbackCopy=%s)", async fallbackCopy => {
  using repo = repository();
  localDependencies(repo.cwd);
  repo.settings({ fallbackCopy });
  // On macOS exercise the portable branch in the child only; the APFS case runs natively above.
  const portable = join(repo.home, "portable.ts");
  writeFileSync(portable, `Object.defineProperty(process, "platform", { value: "linux" });`);

  const response = await repo.task("noop", ["--preload", portable]);

  expect(response.code, response.err).toBe(0);
  expect(existsSync(join(repo.tree(response.out.trim()), "node_modules", "fixture", "index.js"))).toBe(fallbackCopy);
  if (!fallbackCopy) expect(response.err).toContain("taskWorktrees.fallbackCopy");
});

test("Task Verification write worktrees reuse configured dependencies and cancelled ledger tasks require force", async () => {
  using repo = repository();
  localDependencies(repo.cwd);
  repo.settings({ dependencyDirs: [".cache/build"], fallbackCopy: true, graceDays: 0 });
  using ledger = new Database(repo.stateFile);
  const id = randomUUID();
  ledger.exec("CREATE TABLE verified_tasks (id TEXT PRIMARY KEY, phase TEXT NOT NULL)");
  ledger.query("INSERT INTO verified_tasks VALUES (?, 'running')").run(id);
  const setupScript = join(repo.home, "setup.ts");
  writeFileSync(setupScript, `
import { loadConfig } from ${JSON.stringify(join(import.meta.dir, "../src/config.ts"))};
import { taskWorkspace } from ${JSON.stringify(workspaceModule)};
const config = loadConfig(process.env.EIN_CONFIG);
await taskWorkspace({ id: ${JSON.stringify(id)}, receipt: "job:fixture", attempt: 1, cwd: process.cwd(),
  spec: { mode: "write" } }, AbortSignal.timeout(5000), config);
`);
  const setup = await repo.result(repo.spawn([setupScript]));
  expect(setup.code, setup.err).toBe(0);
  expect(readFileSync(join(repo.tree(id), ".cache", "build", "marker"), "utf8")).toBe("cached");
  expect(existsSync(join(repo.tree(id), "node_modules"))).toBe(false);
  expect((await repo.ein(["task", "clean", id, "--force"])).code).toBe(1);
  ledger.query("UPDATE verified_tasks SET phase = 'cancelled' WHERE id = ?").run(id);

  expect((await repo.ein(["task", "clean", id])).code).toBe(1);
  expect(existsSync(repo.tree(id))).toBe(true);
  const force = await repo.ein(["task", "clean", id, "--force"]);
  expect(force.code, force.err).toBe(0);
  expect(existsSync(repo.tree(id))).toBe(false);
});

test("task clean removes aged abandoned and merged worktrees but preserves recent, unmerged, and dirty worktrees", async () => {
  using repo = repository();
  const [abandoned, merged, unmerged, dirty, recent] = await Promise.all(Array.from({ length: 5 }, () => repo.add()));
  if (!abandoned || !merged || !unmerged || !dirty || !recent) throw new Error("Fixture did not create five worktrees.");
  for (const id of [abandoned, merged, unmerged, dirty]) repo.age(id, 8);
  repo.age(recent, 6);
  for (const id of [merged, unmerged]) {
    writeFileSync(join(repo.tree(id), "source"), id);
    repo.git(["commit", "-qam", "worker commit"], repo.tree(id));
  }
  repo.git(["merge", "--ff-only", "codex/ein-task-" + merged]);
  writeFileSync(join(repo.tree(dirty), "untracked"), "keep");

  const cleanup = await repo.ein(["task", "clean"]);

  expect(cleanup.code, cleanup.err).toBe(0);
  expect([abandoned, merged, unmerged, dirty, recent].filter(id => existsSync(repo.tree(id)))).toEqual([unmerged, dirty, recent]);
  const force = await repo.ein(["task", "clean", dirty, "--force"]);
  expect(force.code, force.err).toBe(0);
  expect(existsSync(repo.tree(dirty))).toBe(false);
  // 7 spawns (5 adds, 2 cleans) ~1.3s locally; macOS CI runs >=2.3x slower, so 12s keeps >2x headroom.
}, 12_000);

/** Without `groups` the ledger predates process-group tracking and has no processGroup column. */
function verificationLedger(path: string, rows: Record<string, string>, groups?: Record<string, number>) {
  using ledger = new Database(path);
  ledger.exec(`CREATE TABLE verified_tasks (id TEXT PRIMARY KEY, phase TEXT NOT NULL${groups ? ", processGroup INTEGER" : ""})`);
  for (const [id, phase] of Object.entries(rows)) {
    if (groups) ledger.query("INSERT INTO verified_tasks VALUES (?, ?, ?)").run(id, phase, groups[id] ?? null);
    else ledger.query("INSERT INTO verified_tasks VALUES (?, ?)").run(id, phase);
  }
}

const commitIn = (repo: ReturnType<typeof repository>, id: string) => {
  writeFileSync(join(repo.tree(id), "source"), id);
  repo.git(["commit", "-qam", "worker commit"], repo.tree(id));
};

test("batch task clean removes legacy worktrees only when the ledger proves they ended and every other condition holds", async () => {
  using repo = repository();
  repo.settings({});
  const ids = await Promise.all(Array.from({ length: 9 }, () => repo.add()));
  const [approved, escalated, unconfirmed, live, unmerged, chained, dirty, recent, locked] = ids;
  if (!approved || !escalated || !unconfirmed || !live || !unmerged || !chained || !dirty || !recent || !locked)
    throw new Error("Fixture did not create nine worktrees.");
  verificationLedger(repo.stateFile, Object.fromEntries(ids.filter(id => id !== unconfirmed)
    .map(id => [id, id === escalated ? "escalated" : id === live ? "running" : "approved"])));
  commitIn(repo, escalated);
  repo.git(["merge", "--ff-only", "codex/ein-task-" + escalated]);
  commitIn(repo, unmerged);
  // A follow-up task branched from an unmerged task: its HEAD exists only on isolated task branches.
  repo.git(["merge", "--ff-only", "codex/ein-task-" + unmerged], repo.tree(chained));
  writeFileSync(join(repo.tree(dirty), "untracked"), "keep");
  repo.git(["worktree", "lock", repo.tree(locked)]);
  for (const id of ids) repo.legacy(id!, id === recent ? 6 : 8);

  const cleanup = await repo.ein(["task", "clean"]);

  expect(cleanup.code, cleanup.err).toBe(0);
  expect(ids.filter(id => existsSync(repo.tree(id!)))).toEqual([unconfirmed, live, unmerged, chained, dirty, recent, locked]);
  expect(cleanup.err).toContain(`작업 ${unconfirmed} 보존: 작업이 끝났는지 확인할 근거가 없습니다.`);
  expect(cleanup.err).toContain(`task clean ${unconfirmed} --confirm-ended`);
  expect(cleanup.err).toContain(`작업 ${live} 보존: 검수 작업이 끝났는지 확인할 수 없습니다.`);
  expect(cleanup.err).toContain(`작업 ${unmerged} 보존: 병합되지 않은 커밋이 있습니다.`);
  expect(cleanup.err).toContain(`작업 ${chained} 보존: 병합되지 않은 커밋이 있습니다.`);
  expect(cleanup.err).toContain(`작업 ${dirty} 보존: 커밋하지 않은 변경이 있습니다.`);
  expect(cleanup.err).toContain(`작업 ${recent} 보존: 정리 유예 기간이 지나지 않았습니다.`);
  expect(repo.git(["branch", "--list", "codex/ein-task-" + approved])).toContain(approved);
  // Locks serialize the 9 adds: 10 spawns ~1.75s locally (~0.17s each); CI >=2.3x slower (~0.6s each, ~6s), so 15s.
}, 15_000);

test("task clean preserves ended ledger tasks whose recorded worker group exit is unconfirmed", async () => {
  using repo = repository();
  repo.settings({});
  const ids = await Promise.all(Array.from({ length: 4 }, () => repo.add()));
  const [legacyGrouped, legacyClear, ownedGrouped, ownedClear] = ids;
  if (!legacyGrouped || !legacyClear || !ownedGrouped || !ownedClear) throw new Error("Fixture did not create four worktrees.");
  verificationLedger(repo.stateFile, Object.fromEntries(ids.map(id => [id, "escalated"])),
    { [legacyGrouped]: 4242, [ownedGrouped]: 4343 });
  for (const id of [ownedGrouped, ownedClear]) {
    const record = repo.tree(id) + ".owner";
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), ledger: repo.stateFile }));
    repo.age(id, 8);
  }
  for (const id of [legacyGrouped, legacyClear]) repo.legacy(id, 8);

  const cleanup = await repo.ein(["task", "clean"]);

  expect(cleanup.code, cleanup.err).toBe(0);
  expect(ids.filter(id => existsSync(repo.tree(id!)))).toEqual([legacyGrouped, ownedGrouped]);
  for (const id of [legacyGrouped, ownedGrouped])
    expect(cleanup.err).toContain(`작업 ${id} 보존: 검수 작업자 프로세스 그룹의 종료가 확인되지 않았습니다.`);
});

test("task clean ID --confirm-ended removes a legacy worktree without a ledger row only when every other condition holds", async () => {
  using repo = repository();
  repo.settings({});
  const ids = await Promise.all(Array.from({ length: 7 }, () => repo.add()));
  const [abandoned, merged, dirty, unmerged, recent, locked, preserved] = ids;
  if (!abandoned || !merged || !dirty || !unmerged || !recent || !locked || !preserved)
    throw new Error("Fixture did not create seven worktrees.");
  commitIn(repo, merged);
  repo.git(["merge", "--ff-only", "codex/ein-task-" + merged]);
  commitIn(repo, unmerged);
  writeFileSync(join(repo.tree(dirty), "untracked"), "keep");
  repo.git(["worktree", "lock", repo.tree(locked)]);
  writeFileSync(repo.tree(preserved) + ".preserved", "");
  for (const id of ids) repo.legacy(id!, id === recent ? 6 : 8);

  const kept: [string, string][] = [
    [dirty, "커밋하지 않은 변경이 있습니다."], [unmerged, "병합되지 않은 커밋이 있습니다."],
    [recent, "정리 유예 기간이 지나지 않았습니다."], [locked, "등록된 격리 작업 브랜치를 확인할 수 없습니다."],
    [preserved, "취소 후 보존한 작업입니다."],
  ];
  for (const [id, reason] of kept) {
    const response = await repo.ein(["task", "clean", id, "--confirm-ended"]);
    expect(response.code, id).toBe(1);
    expect(response.err).toContain(`작업 ${id} 보존: ${reason}`);
    expect(existsSync(repo.tree(id))).toBe(true);
  }
  for (const id of [abandoned, merged]) {
    const response = await repo.ein(["task", "clean", id, "--confirm-ended"]);
    expect(response.code, response.err).toBe(0);
    expect(existsSync(repo.tree(id))).toBe(false);
  }
  // 14 spawns (7 adds, 7 cleans) ~2.15s locally; CI >=2.3x slower (>=5s observed), so 20s.
}, 20_000);

test("task clean refuses --confirm-ended for owned or ledger-recorded worktrees and --force for legacy ones", async () => {
  using repo = repository();
  repo.settings({});
  const [owned, recorded, id] = await Promise.all([repo.add(), repo.add(), repo.add()]);
  verificationLedger(repo.stateFile, { [recorded]: "approved" });
  repo.age(owned, 8);
  for (const legacy of [recorded, id]) repo.legacy(legacy, 8);

  const ownedConfirm = await repo.ein(["task", "clean", owned, "--confirm-ended"]);
  expect(ownedConfirm.code).toBe(1);
  expect(ownedConfirm.err).toContain("소유 기록이 있는 작업은 기록된 종료 근거로 판단하므로 --confirm-ended를 쓸 수 없습니다.");
  const recordedConfirm = await repo.ein(["task", "clean", recorded, "--confirm-ended"]);
  expect(recordedConfirm.code).toBe(1);
  expect(recordedConfirm.err).toContain("검수 원장에 기록된 작업은 원장 상태로 판단하므로 --confirm-ended를 쓸 수 없습니다.");
  expect([owned, recorded].every(kept => existsSync(repo.tree(kept)))).toBe(true);

  const forced = await repo.ein(["task", "clean", id, "--force"]);
  expect(forced.code).toBe(1);
  expect(forced.err).toContain("소유 기록이 없는 worktree는 --force로 정리하지 않습니다.");
  writeFileSync(repo.stateFile, "not a database");
  const unreadable = await repo.ein(["task", "clean"]);
  expect(unreadable.code, unreadable.err).toBe(0);
  expect(unreadable.err).toContain(`작업 ${id} 보존: 검수 원장을 읽을 수 없어 작업이 끝났는지 확인할 수 없습니다.`);
  expect(existsSync(repo.tree(id))).toBe(true);
  // 7 spawns (3 adds, 4 CLI calls) ~1.2s locally; CI >=2.3x slower leaves under 2x headroom at 5s, so 12s.
}, 12_000);

test("ein task --worktree waits for another creator to finish Git's worktree metadata", async () => {
  using repo = repository();
  const common = join(repo.cwd, ".git");
  const partial = join(common, "worktrees", "initializing");
  const probe = join(repo.home, "lock-probe.ts");
  writeFileSync(probe, `
import { Database } from "bun:sqlite";
const exec = Database.prototype.exec;
Database.prototype.exec = function (sql) {
  try { return exec.call(this, sql); }
  catch (error) {
    if (sql === "BEGIN IMMEDIATE" && error.code === "SQLITE_BUSY") console.error("WORKTREE LOCK BUSY");
    throw error;
  }
};
`);
  const completed = await withWorkspaceLock("git-worktree:" + common, AbortSignal.timeout(5000), async () => {
    // Model Git after creating commondir but before writing its contents.
    mkdirSync(partial, { recursive: true });
    writeFileSync(join(partial, "gitdir"), join(repo.home, "initializing", ".git") + "\n");
    writeFileSync(join(partial, "commondir"), "");
    const child = repo.spawn(["--preload", probe, cli, "task", "--runner", "claude", "--worktree", "noop"]);
    const waiting = Promise.withResolvers<true>();
    const errors = (async () => {
      const reader = child.stderr.pipeThrough(new TextDecoderStream()).getReader();
      let output = "";
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return output;
          output += chunk.value;
          if (output.includes("WORKTREE LOCK BUSY\n")) waiting.resolve(true);
        }
      } finally {
        reader.releaseLock();
      }
    })();
    const result = Promise.all([child.exited, new Response(child.stdout).text(), errors]);
    const waited = await Promise.race([waiting.promise, errors.then(() => false)]);
    writeFileSync(join(partial, "commondir"), "../..\n");
    return { waited, result };
  });
  const [code, out, err] = await completed.result;
  expect(code, err).toBe(0);
  expect(completed.waited, err).toBe(true);
  expect(existsSync(repo.tree(out.trim()) + ".owner")).toBe(true);
});

test("cancellation preserves a clean worktree even after the configured grace period", async () => {
  using repo = repository();
  repo.settings({ graceDays: 0 });
  const task = repo.spawn([cli, "task", "--runner", "claude", "--worktree", "wait"]);
  const events = task.stderr.pipeThrough(new TextDecoderStream()).getReader();
  try {
    let output = "";
    let id: string | undefined;
    while (!id) {
      const event = await events.read();
      if (event.done) throw new Error("Fixture worker did not start: " + output);
      output += event.value;
      id = output.match(/^READY ([0-9a-f-]{36})$/mu)?.[1];
    }
    expect((await repo.ein(["task", "clean", id, "--force"])).code).toBe(1);
    task.kill("SIGINT");
    while (!(await events.read()).done) { /* Drain diagnostics until the process closes. */ }
    expect(await task.exited).toBe(1);

    expect((await repo.ein(["task", "clean", id])).code).toBe(1);
    expect(existsSync(repo.tree(id))).toBe(true);
    const force = await repo.ein(["task", "clean", id, "--force"]);
    expect(force.code, force.err).toBe(0);
    expect(existsSync(repo.tree(id))).toBe(false);
    expect(repo.git(["branch", "--list", "codex/ein-task-" + id])).toContain("codex/ein-task-" + id);
  } finally {
    if (task.exitCode === null) task.kill();
    await task.exited;
    events.releaseLock();
  }
  // 6 spawns ~1.0-1.2s locally; CI >=2.3x slower leaves under 2x headroom at 5s, so 12s.
}, 12_000);
