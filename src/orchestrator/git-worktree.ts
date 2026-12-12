import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { SetupError } from "../config";
import { herdrEnvironment } from "../herdr/herdr-environment";
import { withWorkspaceLock } from "../herdr/herdr-workspace-lock";
import { snifferEnvironment } from "../memory/sniffer";
import { ensurePrivateDirectory } from "../private-directory";

const exec = promisify(execFile);

export function worktreeEnvironment() {
  return Object.fromEntries(Object.entries(herdrEnvironment()).filter(([key]) => !key.startsWith("GIT_")));
}

export async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const result = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, signal, env: worktreeEnvironment(), timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  return result.stdout.replace(/\n$/, "");
}

export async function taskWorktreeRoot() {
  const root = join(snifferEnvironment().EIN_HOME, "task-worktrees");
  await mkdir(dirname(root), { recursive: true, mode: 0o700 });
  return realpath(ensurePrivateDirectory(root));
}

export async function taskWorktreeDirectory(id: string) {
  return join(await taskWorktreeRoot(), id);
}

export async function addTaskWorktree(root: string, worktree: {
  readonly directory: string; readonly branch: string; readonly base: string; readonly ledger?: string | null;
}, signal: AbortSignal) {
  const { directory, branch, base, ledger } = worktree;
  // lint-ratchet: fail-open -- A detached HEAD (exit code 1) has no source ref; record null instead of failing.
  const sourceRef = await git(root, ["symbolic-ref", "--quiet", "HEAD"]).catch(error => {
    if (error instanceof Error && "code" in error && error.code === 1) return null;
    throw error;
  });
  const common = await realpath(await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal));
  // Git can read another worktree's commondir between its creation and first write.
  // Key by the shared Git directory so callers from linked checkouts also serialize.
  // Once creation starts, finish registration even if the caller is cancelled.
  await withWorkspaceLock("git-worktree:" + common, signal,
    () => git(root, ["worktree", "add", "-b", branch, directory, base]));
  await writeFile(directory + ".owner", JSON.stringify({ pid: process.pid, base, sourceRef, ledger }),
    { mode: 0o600, flag: "wx" });
}

export async function createTaskWorktree(cwd: string, signal: AbortSignal) {
  let root: string, base: string;
  try {
    root = await realpath(await git(cwd, ["rev-parse", "--show-toplevel"], signal));
    base = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal);
  } catch {
    signal.throwIfAborted();
    throw new SetupError("--worktree requires a Git working tree with a committed HEAD.");
  }
  const id = randomUUID();
  const branch = "codex/ein-task-" + id;
  const directory = await taskWorktreeDirectory(id);
  await addTaskWorktree(root, { branch, base, directory }, signal);
  return { branch, base, root, directory, cwd: join(directory, relative(root, cwd)) };
}

export async function worktreeCwd(cwd: string) {
  try {
    if (await realpath(cwd) === cwd) return cwd;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code)))) throw error;
  }
  throw new SetupError("Task directory is unavailable in the base revision. Run from a committed directory.");
}

export async function reportTaskWorktree(worktree: Awaited<ReturnType<typeof createTaskWorktree>>) {
  const { branch, base, directory } = worktree;
  console.error(`Base: ${base}\nBranch: ${branch}\nWorktree: ${directory}`);
  const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
  const clean = Object.keys(process.env).some(key => key.startsWith("GIT_")) ? 'env -i HOME="$HOME" PATH="$PATH" ' : "";
  const gitCommand = clean + "git -C " + quote(directory);
  console.error(`Diff: ${gitCommand} diff ${base} --`);
  console.error(`Staged diff: ${gitCommand} diff --cached ${base} --`);
  const diffFiles = 'for f do git diff --no-index -- /dev/null "./$f" || [ "$?" -eq 1 ] || exit 2; done';
  console.error(`Untracked diff: (cd ${quote(directory)} && ${gitCommand} ls-files --others --exclude-standard -z | ${clean}xargs -0 sh -c ${quote(diffFiles)} sh)`);
  try {
    const committed = await git(directory, ["diff", "--name-status", base, "HEAD", "--"]);
    const pending = await git(directory, ["status", "--short", "--untracked-files=all"]);
    const changes = [committed && "Committed:\n" + committed, pending].filter(Boolean).join("\n");
    console.error("Changes:\n" + (changes || "(none)"));
  } catch {
    console.error("Changes: Could not collect the summary. Inspect the retained worktree using the commands above.");
  }
}
