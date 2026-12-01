import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { SetupError } from "../config";
import { herdrEnvironment } from "../herdr/herdr-environment";
import { ensurePrivateDirectory } from "../private-directory";
import { snifferEnvironment } from "../memory/sniffer";
import type { TaskSpec } from "./task-spec";
import type { VerificationTask } from "./verification-store";

const exec = promisify(execFile);
function git(cwd: string, args: string[], signal: AbortSignal) {
  return exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, signal, env: herdrEnvironment(), timeout: 30_000, maxBuffer: 1024 * 1024,
  }).then(result => result.stdout.trim());
}

export async function taskWorkspace(task: VerificationTask, signal: AbortSignal) {
  if (task.spec.mode === "read") return task.cwd;
  const root = join(snifferEnvironment().EIN_HOME, "task-worktrees");
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  ensurePrivateDirectory(root);
  const directory = join(root, task.id);
  if (task.attempt === 1) {
    if (await realpath(await git(task.cwd, ["rev-parse", "--show-toplevel"], signal)) !== task.cwd)
      throw new SetupError("쓰기 작업에는 등록된 Git 저장소 루트가 필요합니다.");
    await git(task.cwd, ["worktree", "add", "-b", "codex/ein-task-" + task.id, directory, "HEAD"], signal);
  }
  if (await taskBranch(directory, signal) !== "codex/ein-task-" + task.id)
    throw new SetupError("작업 브랜치가 바뀌었습니다.");
  return directory;
}

export async function snapshot(task: VerificationTask, cwd: string, signal: AbortSignal) {
  if (task.spec.mode === "read") return "";
  if (await taskBranch(cwd, signal) !== "codex/ein-task-" + task.id) throw new SetupError("작업 브랜치가 바뀌었습니다.");
  await git(cwd, ["add", "-A", "--", "."], signal);
  await git(cwd, ["-c", "user.name=Ein Task Runner", "-c", "user.email=ein@localhost", "commit",
    "--no-gpg-sign", "--allow-empty", "-m", "Task " + task.id + " attempt " + task.attempt], signal);
  return git(cwd, ["rev-parse", "HEAD"], signal);
}

function taskBranch(cwd: string, signal: AbortSignal) {
  return git(cwd, ["symbolic-ref", "--short", "HEAD"], signal);
}

export async function matchesSnapshot(cwd: string, revision: string, signal: AbortSignal) {
  if (!revision) return true;
  return await git(cwd, ["rev-parse", "HEAD"], signal) === revision &&
    await git(cwd, ["status", "--porcelain", "--untracked-files=all"], signal) === "";
}

export async function reviewWorkspace(workspace: string, revision: string, signal: AbortSignal) {
  if (!revision) return { cwd: workspace, close: undefined };
  const cwd = await mkdtemp(join(dirname(workspace), "review-"));
  try { await git(workspace, ["worktree", "add", "--detach", cwd, revision], signal); }
  catch (error) {
    await rmdir(cwd).catch(() => {});
    throw error;
  }
  return { cwd, close: async () => {
    await git(workspace, ["worktree", "remove", cwd], AbortSignal.timeout(30_000));
  } };
}

export async function inspectChecks(cwd: string, checks: TaskSpec["checks"]) {
  const root = await realpath(cwd);
  const evidence = [];
  for (const check of checks) {
    const file = join(root, check.path);
    let matched = false, hash = "";
    try {
      if (await realpath(file) !== file) throw new SetupError("심볼릭 링크는 자동 검사할 수 없습니다.");
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new SetupError("자동 검사는 2 MiB 이하의 일반 파일을 지원합니다.");
        const bytes = await handle.readFile();
        hash = createHash("sha256").update(bytes).digest("hex");
        matched = check.contains === undefined || bytes.includes(Buffer.from(check.contains));
      } finally { await handle.close(); }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    evidence.push({ ...check, matched, hash });
  }
  return evidence;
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
