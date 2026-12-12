import { Database } from "bun:sqlite";
import { lstat, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { defaultStateFile, pathFrom, SetupError } from "../config";
import { einCommand } from "../cli-invocation";
import { git, taskWorktreeRoot } from "./git-worktree";
import { missingFile } from "./task-files";
import { worktreeConfig, worktreeSettings } from "./task-options";

const taskId = z.uuid();
const ownerRecord = z.object({
  pid: z.number().int().min(2).max(2 ** 31 - 1),
  base: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  sourceRef: z.string().startsWith("refs/heads/").nullable(),
  ledger: z.string().startsWith("/").nullable().optional(),
});
export const cleanUsage = `${einCommand} task clean [ID [--force | --confirm-ended]]`;
const isolatedBranchPrefix = "refs/heads/codex/ein-task-";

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

/**
 * Receivers clear processGroup only after confirming that the worker group exited, so a recorded group is still
 * unconfirmed. A ledger without the column predates process-group tracking and records no groups.
 */
function verificationTask(path: string, id: string) {
  using db = new Database(path, { readonly: true, strict: true });
  const tracked = db.query<{ name: string }, []>("PRAGMA table_info(verified_tasks)").all().some(column => column.name === "processGroup");
  return db.query<{ phase: string; unconfirmedGroup: number }, [string]>(
    `SELECT phase, ${tracked ? "processGroup IS NOT NULL" : "0"} AS unconfirmedGroup FROM verified_tasks WHERE id = ?`).get(id) ?? undefined;
}

const endedPhases = new Set(["approved", "escalated", "cancelled"]);

/**
 * A worktree created before owner records has no pid or ledger path. Its verification task, if any, lives in the
 * configured receiver state; a missing state file or table means no verification task was ever recorded there.
 */
async function legacyTask(id: string) {
  const path = worktreeConfig()?.stateFile ?? pathFrom(process.cwd(), defaultStateFile);
  if (!await lstat(path).catch(error => { if (!missingFile(error)) throw error; })) return undefined;
  using db = new Database(path, { readonly: true, strict: true });
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'verified_tasks'").get()) return undefined;
  return verificationTask(path, id);
}

/**
 * Latest activity of a worktree without an owner record: its top-level entries, HEAD, index, and reflog.
 * Inactivity is a required condition only; it never proves that the worker ended.
 */
async function lastActivity(cwd: string, signal: AbortSignal) {
  const admin = await git(cwd, ["rev-parse", "--absolute-git-dir"], signal);
  const times = await Promise.all([cwd, join(admin, "HEAD"), join(admin, "index"), join(admin, "logs", "HEAD")].map(path =>
    lstat(path).then(info => info.mtimeMs, error => { if (missingFile(error)) return 0; throw error; })));
  return Math.max(...times);
}

type Cleanup = {
  readonly id: string; readonly cutoff: number; readonly force: boolean; readonly confirmed: boolean; readonly signal: AbortSignal;
};

async function cleanOne(root: string, { id, cutoff, force, confirmed, signal }: Cleanup) {
  const cwd = join(root, id);
  const recordPath = cwd + ".owner";
  const branch = isolatedBranchPrefix + id;
  const info = await lstat(recordPath).catch(error => { if (!missingFile(error)) throw error; });
  if (info && !info.isFile()) return "소유 기록이 없습니다.";
  if (info && confirmed) return "소유 기록이 있는 작업은 기록된 종료 근거로 판단하므로 --confirm-ended를 쓸 수 없습니다.";
  if (!info && force) return "소유 기록이 없는 worktree는 --force로 정리하지 않습니다.";
  if (info && !force && info.mtimeMs > cutoff) return "정리 유예 기간이 지나지 않았습니다.";
  if (await realpath(cwd) !== cwd) return "격리 worktree 경로가 변경됐습니다.";

  let phase: string | undefined, owner: z.infer<typeof ownerRecord> | undefined;
  let task: ReturnType<typeof verificationTask>;
  if (info) {
    owner = ownerRecord.parse(JSON.parse(await readFile(recordPath, { encoding: "utf8", signal })));
    task = owner.ledger ? verificationTask(owner.ledger, id) : undefined;
    phase = task?.phase;
    if (owner.ledger !== undefined) {
      if (!endedPhases.has(phase ?? "")) return "검수 작업이 끝났는지 확인할 수 없습니다.";
    } else if (ownerRunning(owner.pid)) return "소유 프로세스가 실행 중입니다.";
  } else {
    const ledger = await legacyTask(id).then(value => ({ value }), error => {
      signal.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      return undefined;
    });
    if (!ledger) return "검수 원장을 읽을 수 없어 작업이 끝났는지 확인할 수 없습니다.";
    task = ledger.value;
    phase = task?.phase;
    // Only the ledger or the owner's explicit confirmation proves that a legacy worker ended.
    if (phase === undefined) {
      if (!confirmed) return `작업이 끝났는지 확인할 근거가 없습니다. 종료를 직접 확인했다면 ${einCommand} task clean ${id} --confirm-ended로 정리하세요.`;
    } else if (confirmed) return "검수 원장에 기록된 작업은 원장 상태로 판단하므로 --confirm-ended를 쓸 수 없습니다.";
    else if (!endedPhases.has(phase)) return "검수 작업이 끝났는지 확인할 수 없습니다.";
  }
  // Older attached recovery could end a task while its worker group's exit was never confirmed.
  if (task?.unconfirmedGroup) return "검수 작업자 프로세스 그룹의 종료가 확인되지 않았습니다.";
  const preserved = await lstat(cwd + ".preserved").catch(error => { if (!missingFile(error)) throw error; });
  if (!force && (preserved || phase === "cancelled")) return "취소 후 보존한 작업입니다.";

  const common = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal);
  const command = ["--git-dir", common, "worktree"];
  const worktrees = await git(root, [...command, "list", "--porcelain", "-z"], signal);
  const fields = worktrees.split("\0\0").map(entry => entry.split("\0")).find(entry => entry[0] === "worktree " + cwd);
  if (!fields?.includes("branch " + branch) ||
      fields.some(field => field === "locked" || field.startsWith("locked "))) return "등록된 격리 작업 브랜치를 확인할 수 없습니다.";
  if (!owner && await lastActivity(cwd, signal) > cutoff) return "정리 유예 기간이 지나지 않았습니다.";

  if (!force) {
    if (await git(cwd, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"], signal))
      return "커밋하지 않은 변경이 있습니다.";
    const head = await git(cwd, ["rev-parse", "--verify", "HEAD"], signal);
    if (!owner) {
      // The base and source branch are unknown, so HEAD must be reachable from a local branch outside isolated tasks.
      const holders = await git(cwd, ["for-each-ref", "--contains", head, "--format=%(refname)", "refs/heads/"], signal);
      if (!holders.split("\n").some(ref => ref && !ref.startsWith(isolatedBranchPrefix))) return "병합되지 않은 커밋이 있습니다.";
    } else if (head !== owner.base) {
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
    console.log(`${cleanUsage}\n유예 기간이 지난 격리 Git worktree를 정리합니다. --force는 작업 ID와 함께 사용하세요.
--confirm-ended는 소유 기록과 검수 원장 기록이 모두 없는 이전 worktree의 작업 종료를 직접 확인했을 때 작업 ID와 함께 사용하세요.`);
    return;
  }
  const [id, flag] = args;
  if (args.length > 2 || (id !== undefined && !taskId.safeParse(id).success) || (flag !== undefined && flag !== "--force" && flag !== "--confirm-ended"))
    throw new SetupError(`사용법: ${cleanUsage}`);
  const force = flag === "--force";
  const confirmed = flag === "--confirm-ended";
  const cutoff = Date.now() - (worktreeSettings()?.graceDays ?? 7) * 86_400_000;
  const root = await taskWorktreeRoot();
  // Owner records name owned worktrees; bare task directories are legacy worktrees created before owner records.
  const candidates = id ? [id] : [...new Set((await readdir(root))
    .map(name => name.endsWith(".owner") ? name.slice(0, -".owner".length) : name))].filter(name => taskId.safeParse(name).success);
  let removed = 0;
  for (const candidate of candidates) {
    signal.throwIfAborted();
    const reason = await cleanOne(root, { id: candidate, force, confirmed, cutoff, signal }).catch(error => {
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
