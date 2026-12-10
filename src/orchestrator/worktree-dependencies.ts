import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { Config } from "../config";
import { git } from "./git-worktree";
import { copyEntry, missingFile, privateInputs, type PrivatePaths } from "./task-files";

type CopyOptions = {
  readonly settings: Config["taskWorktrees"];
  readonly config?: PrivatePaths | undefined;
  readonly signal: AbortSignal;
};

async function entry(path: string) {
  return lstat(path).catch(error => {
    if (!missingFile(error)) throw error;
  });
}

async function prepareParent(root: string, parent: string) {
  let current = root;
  if (parent === root) return true;
  for (const part of relative(root, parent).split("/")) {
    current = join(current, part);
    const info = await entry(current);
    if (info && !info.isDirectory()) return false;
    if (!info) await mkdir(current, { mode: 0o700 });
  }
  return true;
}

export async function cloneWorktreeDependencies(root: string, cwd: string, { settings, config, signal }: CopyOptions) {
  const excluded = await privateInputs(config);
  const targetDevice = (await lstat(cwd)).dev;
  for (const path of settings?.dependencyDirs ?? ["node_modules"]) {
    signal.throwIfAborted();
    const source = join(root, path);
    const dest = join(cwd, path);
    const info = await entry(source);
    if (!info?.isDirectory() || await realpath(source) !== source) continue;
    const ignored = await git(cwd, ["check-ignore", "--quiet", "--", path + "/"], signal).then(() => true, error => {
      // An unignored path or path behind a tracked symlink is not a dependency destination.
      if (error instanceof Error && "code" in error && (error.code === 1 || error.code === 128)) return false;
      throw error;
    });
    if (!ignored || await entry(dest)) continue;

    let clone = process.platform === "darwin" && info.dev === targetDevice;
    while (clone || settings?.fallbackCopy) {
      const staging = await mkdtemp(join(cwd, ".ein-deps-"));
      const payload = join(staging, "payload");
      try {
        // Unlike cp -c, the forced flag never retries with a full copy.
        await copyEntry(source, payload, { root, signal, excluded, mode: clone ? constants.COPYFILE_FICLONE_FORCE : 0 });
        if (await entry(payload) && await prepareParent(cwd, dirname(dest))) await rename(payload, dest);
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error && "code" in error)) throw error;
        if (!clone || !["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"].includes(String(error.code))) {
          console.error("Ein: 작업 의존성을 복제하지 못해 건너뜁니다.");
          break;
        }
        clone = false;
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }
    if (!clone && !settings?.fallbackCopy)
      console.error("Ein: APFS 쓰기 시 복제를 사용할 수 없어 작업 의존성 복사를 건너뜁니다 (taskWorktrees.fallbackCopy).");
  }
}
