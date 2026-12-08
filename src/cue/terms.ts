import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { snifferEnvironment } from "../memory/sniffer";
import { hasMemoryEngine, inspectFolderWithin } from "../setup/folders";
import { ensurePrivateDirectory } from "../private-directory";
import { hasPrivateStateFile, prepareStateFile } from "../state-file";
import type { Prompt } from "./prompt";

// Each lookup runs before the microphone opens, so a stalled tool must not delay recording past this budget.
const lookupBudgetMs = 2000;

async function projectScope(directory: string | undefined, signal: AbortSignal): Promise<string | undefined> {
  if (!directory || !isAbsolute(directory)) return;
  try {
    const cwd = realpathSync(directory);
    if (hasMemoryEngine()) {
      const folder = await inspectFolderWithin(cwd, signal, lookupBudgetMs);
      if (folder.projectId) return "project:" + folder.projectId;
      if (folder.bound) return "folder:" + folder.folderId;
    }
    const git = await promisify(execFile)("git", ["rev-parse", "--show-toplevel"], {
      cwd, encoding: "utf8", env: { PATH: process.env.PATH }, timeout: lookupBudgetMs, killSignal: "SIGKILL", signal,
    });
    const root = realpathSync(git.stdout.replace(/\n$/, ""));
    const subpath = relative(root, cwd);
    if (subpath !== ".." && !subpath.startsWith(".." + sep) && !isAbsolute(subpath)) return "git:" + root;
  } catch {
    signal.throwIfAborted();
    // Vocabulary is optional when a working directory, registration or lookup is unavailable.
    return;
  }
}

const databasePath = () => join(snifferEnvironment().EIN_HOME, "cue", "terms.sqlite");

function validTerm(term: string): boolean {
  return term.length > 0 && term.length <= 128 && term === term.trim() && term.isWellFormed()
    && !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(term);
}

function projectHints(project: string | undefined, configured: string[]): string[] {
  const path = databasePath();
  if (!project || !existsSync(path)) return configured;
  try {
    ensurePrivateDirectory(dirname(path));
    if (!hasPrivateStateFile(path)) return configured;
    using db = new Database(path, { readonly: true });
    const saved = db.query<{ term: string }, [string]>(
      "SELECT term FROM terms WHERE project = ? ORDER BY rowid DESC LIMIT 64",
    ).all(project);
    const hints = new Set<string>();
    let length = 0;
    for (const hint of [...saved.map(row => row.term).filter(validTerm), ...configured.map(value => value.trim())]) {
      if (hints.has(hint) || length + hint.length > 2048) continue;
      hints.add(hint);
      length += hint.length + 1;
      if (hints.size === 64) break;
    }
    return [...hints];
  } catch {
    return configured;
  }
}

export async function projectVocabulary(directory: string | undefined, configured: string[], review: boolean, signal: AbortSignal) {
  const project = review || existsSync(databasePath()) ? await projectScope(directory, signal) : undefined;
  return { project, hints: projectHints(project, configured) };
}

export async function reviewTerm(review: Prompt, project: string, draft: string): Promise<void> {
  const term = await review.question("현재 초안에서 저장할 용어 하나를 그대로 입력하세요 (Enter로 취소) > ");
  if (!term) return;
  if (!validTerm(term) || !draft.includes(term)) {
    console.log("현재 초안에 있는 128자 이하의 용어를 입력하세요. 제어 문자와 < >는 사용할 수 없습니다.");
    return;
  }
  const answer = await review.question(`${JSON.stringify(term)} 표기를 이 프로젝트의 전사·정리 힌트로 저장할까요? [y/N] > `);
  if (answer.trim().toLowerCase() !== "y") return;
  try {
    const path = databasePath();
    mkdirSync(snifferEnvironment().EIN_HOME, { recursive: true, mode: 0o700 });
    ensurePrivateDirectory(dirname(path));
    prepareStateFile(path);
    using db = new Database(path);
    db.exec("PRAGMA busy_timeout=2000");
    db.exec("CREATE TABLE IF NOT EXISTS terms (project TEXT NOT NULL, term TEXT NOT NULL, UNIQUE(project, term))");
    db.query("INSERT OR REPLACE INTO terms (project, term) VALUES (?, ?)").run(project, term);
    console.log("프로젝트 용어를 저장했습니다.");
  } catch {
    console.log("프로젝트 용어를 저장할 수 없습니다. 초안 검토를 계속하세요.");
  }
}
