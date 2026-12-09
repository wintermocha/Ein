import { Database } from "bun:sqlite";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { SetupError } from "../config";
import { einCommand } from "../cli-invocation";
import { git, taskWorktreeRoot } from "./git-worktree";
import { missingFile } from "./task-files";
import { worktreeSettings } from "./task-options";

const taskId = z.uuid();
const ownerRecord = z.object({
  pid: z.number().int().min(2).max(2 ** 31 - 1),
  base: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  sourceRef: z.string().startsWith("refs/heads/").nullable(),
  ledger: z.string().startsWith("/").nullable().optional(),
});
export const cleanUsage = `${einCommand} task clean [ID [--force]]`;

function ownerRunning(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return false;
      if (error.code === "EPERM") return true;
    }
    throw error;
  }
}

function verificationPhase(path: string, id: string) {
  using db = new Database(path, { readonly: true, strict: true });
  return db.query<{ phase: string }, [string]>("SELECT phase FROM verified_tasks WHERE id = ?").get(id)?.phase;
}

type Cleanup = { readonly id: string; readonly cutoff: number; readonly force: boolean; readonly signal: AbortSignal };

async function cleanOne(root: string, { id, cutoff, force, signal }: Cleanup) {
  const cwd = join(root, id);
  const recordPath = cwd + ".owner";
  const info = await lstat(recordPath).catch(error => { if (!missingFile(error)) throw error; });
  if (!info?.isFile()) return "소유 기록이 없습니다.";
  if (!force && info.mtimeMs > cutoff) return "정리 유예 기간이 지나지 않았습니다.";
  if (await realpath(cwd) !== cwd) return "격리 worktree 경로가 변경됐습니다.";

  const owner = ownerRecord.parse(JSON.parse(await readFile(recordPath, { encoding: "utf8", signal })));
  const phase = owner.ledger ? verificationPhase(owner.ledger, id) : undefined;
  if (owner.ledger !== undefined) {
    if (phase !== "approved" && phase !== "escalated" && phase !== "cancelled")
      return "검수 작업이 끝났는지 확인할 수 없습니다.";
  } else if (ownerRunning(owner.pid)) return "소유 프로세스가 실행 중입니다.";
  const preserved = await lstat(cwd + ".preserved").catch(error => { if (!missingFile(error)) throw error; });
  if (!force && (preserved || phase === "cancelled")) return "취소 후 보존한 작업입니다.";

  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal);
  const command = ["--git-dir", common, "worktree"];
  const worktrees = await git(root, [...command, "list", "--porcelain", "-z"], signal);
  const fields = worktrees.split("\0\0").map(entry => entry.split("\0")).find(entry => entry[0] === "worktree " + cwd);
  if (!fields?.includes("branch refs/heads/codex/ein-task-" + id) ||
      fields.some(field => field === "locked" || field.startsWith("locked "))) return "등록된 격리 작업 브랜치를 확인할 수 없습니다.";

  if (!force) {
    if (await git(cwd, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], signal))
      return "커밋하지 않은 변경이 있습니다.";
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"], signal);
    if (head !== owner.base) {
      const merged = owner.sourceRef && await git(cwd, ["merge-base", "--is-ancestor", head, owner.sourceRef], signal)
        .then(() => true, error => {
          if (error instanceof Error && "code" in error && error.code === 1) return false;
          throw error;
        });
      if (!merged) return "병합되지 않은 커밋이 있습니다.";
    }
  }
  // Keep the branch as a recovery reference, even for an explicit force removal.
  await git(root, [...command, "remove", ...(force ? ["--force"] : []), "--", cwd], signal);
  for (const suffix of [".owner", ".preserved", ".base-tree", ".dependencies", ".dependency-links"])
    await rm(cwd + suffix, { recursive: suffix === ".dependencies", force: true });
}

export async function cleanTaskWorktrees(args: string[], signal: AbortSignal) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(`${cleanUsage}\n유예 기간이 지난 격리 Git worktree를 정리합니다. --force는 작업 ID와 함께 사용하세요.`);
    return;
  }
  const [id, flag] = args;
  if (args.length > 2 || (id !== undefined && !taskId.safeParse(id).success) || (flag !== undefined && flag !== "--force"))
    throw new SetupError(`사용법: ${cleanUsage}`);
  const force = flag === "--force";
  const cutoff = Date.now() - (worktreeSettings()?.graceDays ?? 7) * 86_400_000;
  const root = await taskWorktreeRoot();
  const candidates = id ? [id] : (await readdir(root)).filter(name => name.endsWith(".owner"))
    .map(name => name.slice(0, -".owner".length)).filter(name => taskId.safeParse(name).success);
  let removed = 0;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    const reason = await cleanOne(root, { id: candidate, force, cutoff, signal }).catch(error => {
      signal.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      return "작업 상태를 확인하거나 worktree를 정리하지 못했습니다.";
    });
    if (reason) {
      if (id) throw new SetupError(`작업 ${id} 보존: ${reason}`);
      console.error(`작업 ${candidate} 보존: ${reason}`);
    } else {
      removed++;
      console.log(`작업 ${candidate} worktree를 정리했습니다.`);
    }
  }
  if (!removed) console.log("정리한 작업 worktree가 없습니다.");
}
