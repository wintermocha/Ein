import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config";
import { git } from "../src/orchestrator/git-worktree";
import { prepareReviewDependencies } from "../src/orchestrator/task-command-check";
import { taskSpec } from "../src/orchestrator/task-spec";
import { existingTaskWorkspace, matchesSnapshot, reviewWorkspace, snapshot, taskReference, taskWorkspace } from "../src/orchestrator/task-workspace";
import type { VerificationTask } from "../src/orchestrator/verification-ledger";

async function fixture(run: (root: string, task: VerificationTask, signal: AbortSignal) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ein-workspace-")));
  const home = process.env.EIN_HOME;
  process.env.EIN_HOME = join(root, ".ein");
  const signal = AbortSignal.timeout(10_000);
  try {
    const task: VerificationTask = { id: randomUUID(), receipt: randomUUID(), attempt: 1, runner: "codex", feedback: "", main: null,
      cwd: root, spec: taskSpec.parse({ goal: "Review the project", criteria: ["count results"] }), request: "Review the project" };
    await run(root, task, signal);
  } finally {
    if (home === undefined) delete process.env.EIN_HOME;
    else process.env.EIN_HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}

test("a folder investigation reviews its pinned files after resumption and never writes to original files", () => fixture(async (root, task, signal) => {
  await writeFile(join(root, "input"), "input");
  await writeFile(join(root, ".env"), "private");
  await symlink(".env", join(root, "alias"));
  await symlink("input", join(root, "local"));
  const workspace = await taskWorkspace(task, signal);
  for (const sensitive of [".env", "alias", ".ein"]) await expect(access(join(workspace, sensitive))).rejects.toThrow();
  expect(await readFile(join(workspace, "local"), "utf8")).toBe("input");
  const before = await snapshot(task, workspace, signal);
  expect(await taskReference(task, workspace, before, signal)).toBe("");
  await writeFile(join(workspace, "input"), "candidate");
  const revision = await snapshot(task, workspace, signal);
  expect(await taskReference(task, workspace, revision, signal)).toContain(workspace);
  await writeFile(join(workspace, "input"), "later worker edit");
  const reopened = await existingTaskWorkspace(task, signal);
  const review = await reviewWorkspace(reopened, revision, signal);
  try {
    expect(await readFile(join(review.cwd, "input"), "utf8")).toBe("candidate");
    expect(await matchesSnapshot(review.cwd, revision, signal)).toBe(true);
    await writeFile(join(review.cwd, "cache"), "generated");
    expect(await matchesSnapshot(review.cwd, revision, signal)).toBe(false);
    expect(await readFile(join(root, "input"), "utf8")).toBe("input");
    await expect(access(join(root, "cache"))).rejects.toThrow();
  } finally { await review.close?.(); }
  await expect(access(review.cwd)).rejects.toThrow();
}));

test("Git workers import working files and command copies preserve installed dependencies without modifying the project or reviewed revision", () => fixture(async (root, task, signal) => {
  await git(root, ["init", "--quiet"]);
  await writeFile(join(root, ".gitignore"), "node_modules/\n.ein/\n");
  await writeFile(join(root, "source"), "committed");
  await writeFile(join(root, "removed"), "removed");
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "-qm", "base"]);
  await writeFile(join(root, "source"), "pending");
  await writeFile(join(root, "spec"), "untracked");
  await rm(join(root, "removed"));
  const dep = "node_modules/typescript/bin/tsc";
  await mkdir(join(root, "node_modules/.bin"), { recursive: true });
  await mkdir(join(root, "node_modules/typescript/bin"), { recursive: true });
  const program = "#!" + process.execPath + "\nawait Bun.write('cache', await Bun.file('source').text());";
  await writeFile(join(root, dep), program, { mode: 0o755 });
  await symlink("../typescript/bin/tsc", join(root, "node_modules/.bin/tsc"));
  const workspace = await taskWorkspace(task, signal);
  expect(await readFile(join(workspace, "source"), "utf8")).toBe("pending");
  expect(await readFile(join(workspace, "spec"), "utf8")).toBe("untracked");
  await expect(access(join(workspace, "removed"))).rejects.toThrow();
  const firstRevision = await snapshot(task, workspace, signal);
  expect(await taskReference(task, workspace, firstRevision, signal)).toBe("");
  expect(await git(workspace, ["ls-tree", "--name-only", firstRevision, "node_modules"])).toBe("");
  await writeFile(join(workspace, "source"), "finished");
  await writeFile(join(workspace, dep), "worker package");
  await writeFile(join(workspace, ".gitignore"), ".ein/\n");
  await git(workspace, ["add", "."]);
  const revision = await snapshot(task, workspace, signal);
  expect(await git(workspace, ["rev-parse", revision + "^"])).toBe(firstRevision);
  expect(await taskReference(task, workspace, revision, signal)).toContain(revision);
  expect(await git(workspace, ["diff", "--name-only", revision + "^", revision])).toBe(".gitignore\nsource");
  expect(await git(workspace, ["show", revision + "^:source"])).toBe("pending");
  expect(await git(workspace, ["ls-tree", "--name-only", revision, "node_modules"])).toBe("");
  await writeFile(join(root, dep), "later original package");
  const run = await reviewWorkspace(await existingTaskWorkspace(task, signal), revision, signal, true);
  try {
    expect(run.requiresBunInstall).toBe(false);
    const command = Bun.spawn([join(run.cwd, "node_modules/.bin/tsc")], { cwd: run.cwd, stdout: "ignore", stderr: "inherit" });
    expect(await command.exited).toBe(0);
    expect(await readFile(join(run.cwd, "cache"), "utf8")).toBe("finished");
    await writeFile(join(run.cwd, dep), "check package");
  } finally { await run.close?.(); }
  const clean = await reviewWorkspace(workspace, revision, signal);
  try {
    expect(await matchesSnapshot(clean.cwd, revision, signal)).toBe(true);
    await expect(access(join(clean.cwd, "cache"))).rejects.toThrow();
    expect(await readFile(join(root, "source"), "utf8")).toBe("pending");
    expect(await readFile(join(root, dep), "utf8")).toBe("later original package");
    expect(await readFile(join(workspace, dep), "utf8")).toBe("worker package");
  } finally { await clean.close?.(); }
}));

test("installed project links resolve inside the worker and the pinned command checkout", () => fixture(async (root, task, signal) => {
  await git(root, ["init", "--quiet"]);
  await writeFile(join(root, ".gitignore"), "node_modules/\n.ein/\n");
  await writeFile(join(root, "package.json"), JSON.stringify({
    name: "fixture", workspaces: ["packages/*"], dependencies: { linked: "link:./local-lib" },
  }));
  for (const [dir, name] of [["packages/shared", "@fixture/shared"], ["local-lib", "linked"]] as const) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    await writeFile(join(root, dir, "value"), "original");
  }
  await mkdir(join(root, "node_modules/@fixture"), { recursive: true });
  await mkdir(join(root, "node_modules/.bin"));
  await symlink("../@fixture/shared/value", join(root, "node_modules/.bin/read-value"));
  await symlink("../../packages/shared", join(root, "node_modules/@fixture/shared"));
  await symlink("../local-lib", join(root, "node_modules/linked"));
  await symlink("../.git", join(root, "node_modules", "private-link"));
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "-qm", "base"]);
  const workspace = await taskWorkspace(task, signal);
  const shared = "node_modules/@fixture/shared";
  const linked = "node_modules/linked";
  expect(await realpath(join(workspace, shared))).toBe(join(workspace, "packages/shared"));
  expect(await realpath(join(workspace, linked))).toBe(join(workspace, "local-lib"));
  await expect(access(join(workspace, "node_modules/private-link"))).rejects.toThrow();
  await writeFile(join(workspace, shared, "value"), "reviewed");
  const revision = await snapshot(task, workspace, signal);
  await writeFile(join(workspace, shared, "value"), "later worker edit");
  await rm(join(root, "local-lib"), { recursive: true });
  const review = await reviewWorkspace(workspace, revision, signal, true);
  try {
    expect(review.requiresBunInstall).toBe(false);
    expect(await realpath(join(review.cwd, shared))).toBe(join(review.cwd, "packages/shared"));
    expect(await realpath(join(review.cwd, linked))).toBe(join(review.cwd, "local-lib"));
    expect(await readFile(join(review.cwd, shared, "value"), "utf8")).toBe("reviewed");
    expect(await readFile(join(review.cwd, "node_modules/.bin/read-value"), "utf8")).toBe("reviewed");
    expect(await readFile(join(review.cwd, linked, "value"), "utf8")).toBe("original");
  } finally { await review.close?.(); }
  await rm(join(workspace, "packages/shared/value"));
  const removed = await snapshot(task, workspace, signal);
  await expect(reviewWorkspace(workspace, removed, signal, true)).rejects.toThrow(/의존성 링크/u);
  // A cache captured by an older runner cannot reconstruct missing project links on resume.
  await rm(workspace + ".dependency-links");
  await expect(reviewWorkspace(workspace, revision, signal, true)).rejects.toThrow(/잠금/u);
}));

async function installLocalRelease(cwd: string, version: string) {
  await writeFile(join(cwd, "package.json"), JSON.stringify({
    name: "fixture", dependencies: { "fixture-dep": "file:./" + version },
  }));
  const result = Bun.spawnSync([process.execPath, "install", "--offline", "--ignore-scripts"], { cwd });
  expect(result.exitCode).toBe(0);
}

function installedVersion(cwd: string) {
  const result = Bun.spawnSync([process.execPath, "-p", "require('fixture-dep/package.json').version"], { cwd });
  expect(result.exitCode).toBe(0);
  return result.stdout.toString().trim();
}

async function createDependencyProject(root: string) {
  await git(root, ["init", "--quiet"]);
  await writeFile(join(root, ".gitignore"), "node_modules/\n.ein/\n");
  for (const release of ["1.0.0", "2.0.0"]) {
    await mkdir(join(root, release));
    await writeFile(join(root, release, "package.json"), JSON.stringify({ name: "fixture-dep", version: release }));
  }
  await installLocalRelease(root, "1.0.0");
  await git(root, ["add", "."]);
  await git(root, ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "-qm", "base"]);
}

test.skipIf(process.platform !== "darwin")("command copies verify the dependency version requested by the reviewed revision after resumption", () => fixture(async (root, task, signal) => {
  await createDependencyProject(root);
  const workspace = await taskWorkspace(task, signal);
  expect(installedVersion(workspace)).toBe("1.0.0");
  await installLocalRelease(workspace, "2.0.0");
  expect(installedVersion(workspace)).toBe("2.0.0");
  expect(await readFile(join(workspace, "bun.lock"), "utf8")).not.toBe(await readFile(join(root, "bun.lock"), "utf8"));
  const revision = await snapshot(task, workspace, signal);
  await installLocalRelease(workspace, "1.0.0");
  const check = await reviewWorkspace(await existingTaskWorkspace(task, signal), revision, signal, true);
  try {
    expect(check.requiresBunInstall).toBe(true);
    await expect(access(join(check.cwd, "node_modules"))).rejects.toThrow();
    await prepareReviewDependencies(check.cwd, signal);
    expect(installedVersion(check.cwd)).toBe("2.0.0");
    expect(installedVersion(workspace)).toBe("1.0.0");
  } finally { await check.close?.(); }
}));

test.skipIf(process.platform !== "darwin")("a mismatched lock cannot pass dependency preparation using the initially installed package", () => fixture(async (root, task, signal) => {
  await createDependencyProject(root);
  const workspace = await taskWorkspace(task, signal);
  await installLocalRelease(workspace, "2.0.0");
  await writeFile(join(workspace, "bun.lock"), await readFile(join(root, "bun.lock")));
  const check = await reviewWorkspace(workspace, await snapshot(task, workspace, signal), signal, true);
  try {
    expect(check.requiresBunInstall).toBe(true);
    await expect(prepareReviewDependencies(check.cwd, signal)).rejects.toThrow(/의존성/u);
  } finally { await check.close?.(); }
}));

test("removing the lockfile prevents reusing installed dependencies", () => fixture(async (root, task, signal) => {
  await createDependencyProject(root);
  const workspace = await taskWorkspace(task, signal);
  await rm(join(workspace, "bun.lock"));
  const revision = await snapshot(task, workspace, signal);
  await expect(reviewWorkspace(workspace, revision, signal, true)).rejects.toThrow(/잠금/u);
}));

test.skipIf(process.platform !== "darwin")("removing the worker install requires preparing a fresh copy for checks", () => fixture(async (root, task, signal) => {
  await createDependencyProject(root);
  const workspace = await taskWorkspace(task, signal);
  await rm(join(workspace, "node_modules"), { recursive: true });
  const check = await reviewWorkspace(workspace, await snapshot(task, workspace, signal), signal, true);
  try {
    expect(check.requiresBunInstall).toBe(true);
    await expect(access(join(check.cwd, "node_modules"))).rejects.toThrow();
    await prepareReviewDependencies(check.cwd, signal);
    expect(installedVersion(check.cwd)).toBe("1.0.0");
  } finally { await check.close?.(); }
}));

test("removing all dependency inputs prevents reusing the original install", () => fixture(async (root, task, signal) => {
  await createDependencyProject(root);
  const workspace = await taskWorkspace(task, signal);
  for (const path of ["package.json", "bun.lock", "1.0.0", "2.0.0"])
    await rm(join(workspace, path), { recursive: true });
  const revision = await snapshot(task, workspace, signal);
  await expect(reviewWorkspace(workspace, revision, signal, true)).rejects.toThrow(/의존성/u);
}));

test("resuming a legacy revision with unchanged dependency inputs restores its original installation", () => fixture(async (root, task, signal) => {
  await createDependencyProject(root);
  const workspace = await taskWorkspace(task, signal);
  await git(workspace, ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit",
    "--allow-empty", "-qm", "Task " + task.id + " attempt 1"]);
  const revision = await git(workspace, ["rev-parse", "HEAD"]);
  await installLocalRelease(workspace, "2.0.0");
  const check = await reviewWorkspace(await existingTaskWorkspace(task, signal), revision, signal, true);
  try {
    expect(check.requiresBunInstall).toBe(false);
    expect(installedVersion(check.cwd)).toBe("1.0.0");
  } finally { await check.close?.(); }
}));

test("a committed receiver token is excluded from both worker and review while ordinary tracked files remain available", () => fixture(async (root, task, signal) => {
  await git(root, ["init", "--quiet"]);
  const configFile = join(root, ".ein", "config.json");
  const token = "receiver-bot.credential";
  await mkdir(join(root, ".ein"));
  await writeFile(configFile, JSON.stringify({ team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [], botTokenFile: join(root, token) }));
  await writeFile(join(root, token), "receiver-private");
  await writeFile(join(root, ".env.example"), "PUBLIC_ORIGIN=");
  await git(root, ["add", "--", token, ".env.example"]);
  await git(root, ["-c", "user.name=Fixture", "-c", "user.email=test@localhost", "commit", "-qm", "project files"]);
  const workspace = await taskWorkspace(task, signal, loadConfig(configFile));
  await expect(access(join(workspace, token))).rejects.toThrow();
  await expect(access(join(workspace, ".git"))).rejects.toThrow();
  const review = await reviewWorkspace(workspace, await snapshot(task, workspace, signal), signal);
  try {
    expect(await readFile(join(review.cwd, ".env.example"), "utf8")).toBe("PUBLIC_ORIGIN=");
    await expect(access(join(review.cwd, token))).rejects.toThrow();
    expect(await readFile(join(root, token), "utf8")).toBe("receiver-private");
  } finally { await review.close?.(); }
  expect(await git(root, ["branch", "--list", "codex/ein-task-*"])).toBe("");
}));
