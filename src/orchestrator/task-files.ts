import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { SetupError, type Config } from "../config";
import { git } from "./git-worktree";
import { snifferEnvironment } from "../memory/sniffer";

export const missingFile = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const localSecrets = new Set([".git", ".ssh", ".aws", ".gnupg", ".codex", ".claude", ".ein", ".npmrc", ".netrc"]);

export type PrivatePaths = Pick<Config, "stateFile" | "botTokenFile" | "appTokenFile">;

/** Do not import receiver state or credentials even when the selected project contains EIN_HOME. */
export async function privateInputs(config?: PrivatePaths) {
  const paths = snifferEnvironment();
  const excluded = [paths.EIN_CONFIG, paths.EIN_HOME, config?.stateFile, config?.botTokenFile, config?.appTokenFile]
    .filter((path): path is string => Boolean(path));
  if (config) for (const suffix of ["-wal", "-shm", "-journal", ".receiver-lock", ".receiver-lock-journal", ".orchestration"])
    excluded.push(config.stateFile + suffix);
  for (const state of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "EIN_SNIFFER_TOKEN_FILE"]) {
    if (process.env[state]) excluded.push(resolve(process.env[state]));
  }
  const canonical = await Promise.all(excluded.map(path => realpath(path).catch(error => {
    if (missingFile(error)) return resolve(path);
    throw error;
  })));
  return new Set([...excluded, ...canonical]);
}

// A linked worktree exposes the commit and its objects. Use a filtered file snapshot when the commit contains receiver data.
export async function hasCommittedPrivateInputs(root: string, commit: string, excluded: Set<string>, signal: AbortSignal) {
  if (excluded.has(root)) return true;
  const paths = [...excluded].filter(path => path.startsWith(root + "/")).map(path => relative(root, path));
  return paths.length > 0 && Boolean(await git(root, ["--literal-pathspecs", "ls-tree", "-z", "--name-only", commit, "--", ...paths], signal));
}

function privateInput(path: string, root: string, excluded: Set<string>) {
  const parts = relative(root, path).split("/");
  return parts.some(part => localSecrets.has(part) || part === ".env" ||
    (part.startsWith(".env.") && ![".env.example", ".env.sample", ".env.template"].includes(part))) ||
    [...excluded].some(prefix => (prefix === root || prefix.startsWith(root + "/")) &&
      (path === prefix || path.startsWith(prefix + "/")));
}

type FileCopy = {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly excluded?: Set<string>;
  readonly recordLink?: (path: string, target: string) => void;
  readonly mode?: number;
};

export async function copyEntry(source: string, dest: string, options: FileCopy) {
  const { root, signal, excluded, recordLink, mode = constants.COPYFILE_FICLONE } = options;
  signal.throwIfAborted();
  if (excluded && privateInput(source, root, excluded)) return;
  const info = await lstat(source);
  if (info.isDirectory()) {
    await mkdir(dest, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(source)) await copyEntry(join(source, entry), join(dest, entry), options);
  } else if (info.isFile()) {
    await copyFile(source, dest, mode);
    await chmod(dest, info.mode & 0o777);
  } else if (info.isSymbolicLink()) {
    const target = await readlink(source);
    let resolved: string;
    try { resolved = await realpath(source); }
    catch (error) { if (missingFile(error) && excluded) return; throw error; }
    const lexical = resolve(dirname(source), target);
    if (isAbsolute(target) || !lexical.startsWith(root + "/") || !resolved.startsWith(root + "/") ||
        (excluded && (privateInput(lexical, root, excluded) || privateInput(resolved, root, excluded)))) {
      if (excluded) return;
      throw new SetupError("작업 폴더 밖을 가리키는 링크는 검수할 수 없습니다.");
    }
    if (recordLink) recordLink(source, target);
    else await symlink(target, dest);
  }
}

export async function copyProject(root: string, dest: string, signal: AbortSignal, excluded?: Set<string>) {
  for (const name of await readdir(root))
    await copyEntry(join(root, name), join(dest, name), { root, signal, ...(excluded && { excluded }) });
}

/** Overlay tracked edits, deletions and unignored new files onto the branch's committed base. */
export async function importWorkingChanges(root: string, cwd: string, excluded: Set<string>, signal: AbortSignal, dependencies: boolean) {
  const pathsToCopy = dependencies ? [".", ":(top,exclude)node_modules"] : ["."];
  const changes = await git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD", "--", ...pathsToCopy], signal);
  const added = await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathsToCopy], signal);
  const paths = [...new Set((changes + added).split("\0").filter(Boolean))].sort();
  for (const path of paths) {
    const target = join(cwd, path);
    const parent = await realpath(dirname(target)).catch(error => {
      if (!missingFile(error) && !(error instanceof Error && "code" in error && error.code === "ENOTDIR")) throw error;
    });
    if (parent === dirname(target)) await rm(target, { force: true, recursive: true });
  }
  for (const path of paths) {
    const source = join(root, path);
    if (privateInput(source, root, excluded)) continue;
    const info = await lstat(source).catch(error => {
      if (!missingFile(error) && !(error instanceof Error && "code" in error && error.code === "ENOTDIR")) throw error;
    });
    if (!info || info.isDirectory() || await realpath(dirname(source)) !== dirname(source)) continue;
    const target = join(cwd, path);
    await mkdir(dirname(target), { recursive: true });
    if (await realpath(dirname(target)) !== dirname(target)) throw new SetupError("프로젝트 경로가 작업 폴더 밖을 가리킵니다.");
    await copyEntry(source, target, { root, signal, excluded });
  }
}

/** Capture installed JS dependencies once, unless the project vendors them in Git. */
export async function importDependencies(root: string, workspace: string, excluded: Set<string>, signal: AbortSignal) {
  const source = join(root, "node_modules");
  const info = await lstat(source).catch(error => { if (!missingFile(error)) throw error; });
  if (!info?.isDirectory() || await git(root, ["ls-tree", "--name-only", "HEAD", "--", "node_modules"], signal)) return false;
  const installed = workspace + ".dependencies";
  await mkdir(installed, { mode: 0o700 });
  // The cache is outside the project. Keep relative link text inert until its checkout exists.
  const links: [string, string][] = [];
  const record = (path: string, target: string) => { links.push([relative(source, path), target]); };
  for (const name of await readdir(source)) {
    await copyEntry(join(source, name), join(installed, name), { root, signal, excluded, recordLink: record });
  }
  await writeFile(workspace + ".dependency-links", JSON.stringify(links), { mode: 0o600, flag: "wx" });
  return true;
}

export async function installDependencies(workspace: string, cwd: string, signal: AbortSignal, needsProjectLinks = false) {
  const installed = workspace + ".dependencies";
  const info = await lstat(installed).catch(error => { if (!missingFile(error)) throw error; });
  if (!info?.isDirectory()) return false;
  const metadata = await readFile(workspace + ".dependency-links", { encoding: "utf8", signal }).catch(error => {
    if (!missingFile(error)) throw error;
  });
  // Older caches omit links to workspace packages. Reinstall them from the reviewed lock.
  if (metadata === undefined && needsProjectLinks) return false;
  const dest = join(cwd, "node_modules");
  await mkdir(dest, { mode: 0o700 });
  await copyProject(installed, dest, signal);
  if (metadata === undefined) return true;
  const links = z.array(z.tuple([z.string(), z.string()])).parse(JSON.parse(metadata));
  const excluded = new Set<string>();
  for (const [name, target] of links) {
    signal.throwIfAborted();
    const link = resolve(dest, name);
    const lexical = resolve(dirname(link), target);
    if (isAbsolute(name) || !link.startsWith(dest + "/") || await realpath(dirname(link)) !== dirname(link) ||
        isAbsolute(target) || !lexical.startsWith(cwd + "/") || privateInput(lexical, cwd, excluded))
      throw new SetupError("작업 폴더 밖이나 비공개 파일을 가리키는 의존성 링크는 복원할 수 없습니다.");
    await symlink(target, link);
  }
  // A bin shim can point through another package link; validate once every link is in place.
  for (const [name] of links) {
    signal.throwIfAborted();
    const resolved = await realpath(join(dest, name)).catch(error => { if (!missingFile(error)) throw error; });
    if (!resolved || !resolved.startsWith(cwd + "/") || privateInput(resolved, cwd, excluded))
      throw new SetupError("검수 대상에서 의존성 링크의 대상을 확인할 수 없습니다.");
  }
  return true;
}

export async function checkWorkspaceLinks(root: string, signal: AbortSignal, excludeRootModules = false) {
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal.throwIfAborted();
      if (entry.name === ".git" || (excludeRootModules && dir === root && entry.name === "node_modules")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      if (entry.isSymbolicLink()) {
        const target = await readlink(path);
        const dest = await realpath(path).catch(error => {
          if (missingFile(error)) throw new SetupError("검수할 수 없는 끊어진 심볼릭 링크가 있습니다.");
          throw error;
        });
        if (isAbsolute(target) || !resolve(dir, target).startsWith(root + "/") ||
            !dest.startsWith(root + "/") || relative(root, dest).split("/").includes(".git"))
          throw new SetupError("작업 폴더 밖이나 Git 메타데이터를 가리키는 링크는 검수할 수 없습니다.");
      }
    }
  }
  await visit(root);
}

// Hash path boundaries, file kinds and executable bits as well as contents; never follow a link.
export async function filesDigest(root: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  async function digest(dir: string): Promise<void> {
    for (const name of (await readdir(dir)).sort()) {
      signal.throwIfAborted();
      const path = join(dir, name);
      const info = await lstat(path);
      const type = info.isDirectory() ? "dir" : info.isSymbolicLink() ? "link" : "file";
      hash.update(JSON.stringify([relative(root, path), type]) + "\n");
      if (info.isDirectory()) await digest(path);
      else if (info.isSymbolicLink()) hash.update(JSON.stringify(await readlink(path)) + "\n");
      else if (info.isFile()) {
        const file = createHash("sha256");
        for await (const bytes of createReadStream(path, { signal })) file.update(bytes);
        hash.update(JSON.stringify([info.mode & 0o111, file.digest("hex")]) + "\n");
      } else throw new SetupError("일반 파일, 폴더, 내부 링크만 검수할 수 있습니다.");
    }
  }
  await digest(root);
  return hash.digest("hex");
}

export async function freezeFiles(workspace: string, signal: AbortSignal) {
  const store = workspace + ".snapshots";
  await mkdir(store, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(store, "pending-"));
  try {
    await copyProject(workspace, staging, signal);
    const hash = await filesDigest(staging, signal);
    const dest = join(store, hash);
    if (!await lstat(dest).catch(error => { if (!missingFile(error)) throw error; })) await rename(staging, dest);
    return "files:" + hash;
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}

export async function restoreFiles(workspace: string, revision: string, cwd: string, signal: AbortSignal) {
  const digest = revision.slice("files:".length);
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new SetupError("검수 스냅샷 ID를 확인할 수 없습니다.");
  await copyProject(join(workspace + ".snapshots", digest), cwd, signal);
  if (await filesDigest(cwd, signal) !== digest) throw new SetupError("검수 스냅샷의 내용이 변경되었습니다.");
}
