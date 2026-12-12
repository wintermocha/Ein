import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { SetupError, type Config } from "../config";
import { herdrEnvironment } from "../herdr/herdr-environment";
import { snifferEnvironment } from "../memory/sniffer";
import { addTaskWorktree, git, taskWorktreeDirectory } from "./git-worktree";
import { checkWorkspaceLinks, copyProject, filesDigest, hasCommittedPrivateInputs, importDependencies, importWorkingChanges, installDependencies, freezeFiles, missingFile, privateInputs, restoreFiles } from "./task-files";
import { dependencySnapshot, reviewDependencies } from "./task-dependencies";
import type { VerificationTask } from "./verification-store";
import { cloneWorktreeDependencies } from "./worktree-dependencies";

export { inspectChecks } from "./task-checks";

const exec = promisify(execFile);
function readsOriginal(task: VerificationTask) {
  return task.receipt.startsWith("job:") && task.spec.mode === "read";
}

async function exists(path: string) {
  return lstat(path).then(() => true).catch(error => {
    if (missingFile(error)) return false;
    throw error;
  });
}

async function checkBranch(task: VerificationTask, cwd: string, signal: AbortSignal) {
  if (await git(cwd, ["symbolic-ref", "--short", "HEAD"], signal) !== "codex/ein-task-" + task.id)
    throw new SetupError("작업 브랜치가 바뀌었습니다.");
}

export async function existingTaskWorkspace(task: VerificationTask, signal: AbortSignal) {
  if (readsOriginal(task)) return task.cwd;
  const cwd = await taskWorktreeDirectory(task.id);
  if (await realpath(cwd) !== cwd || !(await lstat(cwd)).isDirectory())
    throw new SetupError("전용 작업 폴더를 확인할 수 없습니다.");
  if (await exists(cwd + ".snapshots")) {
    if (await realpath(cwd + ".snapshots") !== cwd + ".snapshots")
      throw new SetupError("검수 스냅샷 폴더가 변경되었습니다.");
  } else await checkBranch(task, cwd, signal);
  return cwd;
}

const commitIdentity = ["-c", "user.name=Ein Task Runner", "-c", "user.email=ein@localhost"];
async function stageWorkspace(cwd: string, dependencies: boolean, signal: AbortSignal) {
  const paths = ["."];
  if (dependencies) {
    // Git rejects even an exclusion pathspec when the named directory is already ignored.
    try { await git(cwd, ["check-ignore", "--quiet", "--no-index", "--", "node_modules"], signal); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === 1)) throw error;
      paths.push(":(top,exclude)node_modules");
    }
  }
  await git(cwd, ["add", "-A", "--", ...paths], signal);
}

export async function taskWorkspace(task: VerificationTask, signal: AbortSignal, config?: Config) {
  if (readsOriginal(task)) return task.cwd;
  const cwd = await taskWorktreeDirectory(task.id);
  if (task.attempt > 1 && await exists(cwd)) return existingTaskWorkspace(task, signal);
  const orchestrated = task.receipt.startsWith("job:");
  const excluded = orchestrated ? new Set<string>() : await privateInputs(config);
  if (await exists(join(task.cwd, ".git"))) {
    const root = await realpath(await git(task.cwd, ["rev-parse", "--show-toplevel"], signal));
    if (root !== task.cwd) throw new SetupError("작업 폴더가 등록된 Git 저장소 루트와 다릅니다.");
    const head = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal)
      .catch(error => { if (error instanceof Error && "code" in error && error.code === 1) return ""; throw error; });
    if (head && !await hasCommittedPrivateInputs(root, head, excluded, signal)) {
      await addTaskWorktree(root, { directory: cwd, branch: "codex/ein-task-" + task.id, base: head,
        ledger: config?.stateFile ?? null }, signal);
      if (orchestrated) await cloneWorktreeDependencies(root, cwd, { settings: config?.taskWorktrees, config, signal });
      if (!orchestrated) {
        let startingHead = head;
        try {
          const dependencies = await importDependencies(root, cwd, excluded, signal);
          await importWorkingChanges(root, cwd, excluded, signal, dependencies);
          await checkWorkspaceLinks(cwd, signal);
          await stageWorkspace(cwd, dependencies, signal);
          const tree = await git(cwd, ["write-tree"], signal);
          if (tree !== await git(cwd, ["rev-parse", head + "^{tree}"], signal)) {
            await git(cwd, [...commitIdentity, "commit", "--no-gpg-sign", "-m", "Task " + task.id + " initial working state"], signal);
            startingHead = await git(cwd, ["rev-parse", "HEAD"], signal);
          }
          await writeFile(cwd + ".base-tree", tree, { mode: 0o600, flag: "wx" });
          if (dependencies) await installDependencies(cwd, cwd, signal);
        } catch (error) {
          await git(root, ["worktree", "remove", "--force", cwd]);
          await git(root, ["update-ref", "-d", "refs/heads/codex/ein-task-" + task.id, startingHead]);
          await rm(cwd + ".base-tree", { force: true });
          await rm(cwd + ".dependencies", { recursive: true, force: true });
          await rm(cwd + ".dependency-links", { force: true });
          await rm(cwd + ".owner", { force: true });
          throw error;
        }
      }
      return cwd;
    }
  }
  if (orchestrated) throw new SetupError("쓰기 작업에는 커밋된 Git 저장소 루트가 필요합니다.");
  await mkdir(cwd, { mode: 0o700 });
  try {
    await copyProject(task.cwd, cwd, signal, excluded);
    await mkdir(cwd + ".snapshots", { mode: 0o700 });
    await writeFile(cwd + ".base-tree", await filesDigest(cwd, signal), { mode: 0o600, flag: "wx" });
    return cwd;
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    await rm(cwd + ".snapshots", { recursive: true, force: true });
    throw error;
  }
}

export async function snapshot(task: VerificationTask, cwd: string, signal: AbortSignal) {
  if (readsOriginal(task)) return "";
  if (await exists(cwd + ".snapshots")) return freezeFiles(cwd, signal);
  await checkBranch(task, cwd, signal);
  const dependencies = await exists(cwd + ".dependencies");
  const installation = task.receipt.startsWith("job:") ? undefined : await dependencySnapshot(cwd, dependencies, signal);
  const excludeModules = installation?.exclude ?? dependencies;
  if (installation) await checkWorkspaceLinks(cwd, signal, excludeModules);
  if (excludeModules) await git(cwd, ["rm", "--cached", "--ignore-unmatch", "-rf", "--", "node_modules"], signal);
  await stageWorkspace(cwd, excludeModules, signal);
  await git(cwd, [...commitIdentity, "commit",
    "--no-gpg-sign", "--allow-empty", "-m", "Task " + task.id + " attempt " + task.attempt,
    ...(installation ? ["-m", installation.trailer] : [])], signal);
  return git(cwd, ["rev-parse", "HEAD"], signal);
}

export async function taskReference(task: VerificationTask, cwd: string, revision: string, signal: AbortSignal) {
  if (!revision) return "";
  const baseline = await readFile(cwd + ".base-tree", "utf8").catch(error => {
    if (missingFile(error)) return undefined;
    throw error;
  });
  if (revision.startsWith("files:")) return revision === "files:" + baseline ? "" : "\n작업 폴더: " + cwd;
  if (!task.receipt.startsWith("job:") && baseline === await git(cwd, ["rev-parse", revision + "^{tree}"], signal)) return "";
  return "\nGit: " + revision + " (codex/ein-task-" + task.id + ")";
}

export async function matchesSnapshot(cwd: string, revision: string, signal: AbortSignal) {
  if (!revision) return true;
  if (revision.startsWith("files:")) return "files:" + await filesDigest(cwd, signal) === revision;
  return await git(cwd, ["rev-parse", "HEAD"], signal) === revision &&
    await git(cwd, ["status", "--porcelain", "--untracked-files=all"], signal) === "";
}

export async function reviewWorkspace(workspace: string, revision: string, signal: AbortSignal, dependencies = false) {
  if (!revision) return { cwd: workspace, close: undefined, requiresBunInstall: false };
  const cwd = await mkdtemp(join(dirname(workspace), "review-"));
  const files = revision.startsWith("files:");
  let requiresBunInstall = false;
  try {
    if (files) await restoreFiles(workspace, revision, cwd, signal);
    else {
      await git(workspace, ["worktree", "add", "--detach", cwd, revision], signal);
      try {
        if (dependencies) requiresBunInstall = await reviewDependencies(workspace, cwd, revision, signal);
      } catch (error) {
        await git(workspace, ["worktree", "remove", "--force", cwd]);
        throw error;
      }
    }
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  }
  return { cwd, requiresBunInstall, close: async () => {
    if (files) await rm(cwd, { recursive: true, force: true });
    else await git(workspace, ["worktree", "remove", "--force", cwd], AbortSignal.timeout(30_000));
  } };
}

export async function projectMemory(task: VerificationTask, signal: AbortSignal): Promise<string> {
  const { project, memoryQuery } = task.spec;
  if (!project || !memoryQuery) return "";
  const paths = snifferEnvironment();
  const bin = join(paths.EIN_HOME, "bin", "sniffer");
  const env = { ...herdrEnvironment(), ...paths };
  const result = await exec(bin, ["delegate", "--project", project, "--cwd", task.cwd, "--", bin,
    "memory", "search", "--project", project, "--query", memoryQuery, "--limit", "8"], {
    cwd: task.cwd, env, signal, timeout: 30_000, maxBuffer: 128 * 1024,
  });
  return result.stdout;
}
