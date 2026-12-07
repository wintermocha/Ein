import { lstat, readFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { SetupError } from "../config";
import { git } from "./git-worktree";
import { installDependencies, missingFile } from "./task-files";

const trailer = "Ein-Dependency-Tree";
const lockNames = ["bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];
const globPaths = (names: string[]) => names.map(name => ":(glob)**/" + name);
const lockPaths = globPaths(lockNames);
const dependencyPaths = [...lockPaths, ...globPaths([
  "package.json", "bunfig.toml", ".npmrc", ".yarnrc", ".yarnrc.yml", "pnpm-workspace.yaml",
  ".pnpmfile.cjs", "*.patch", "patches/**", ".yarn/patches/**",
])];

async function baselineTree(workspace: string) {
  return readFile(workspace + ".base-tree", "utf8").catch(error => {
    if (missingFile(error)) return undefined;
    throw error;
  });
}

/** Record installation state in the result commit, even if the worker later starts another attempt. */
export async function dependencySnapshot(workspace: string, imported: boolean, signal: AbortSignal) {
  const tracked = !imported && Boolean(await git(workspace, ["ls-tree", "--name-only",
    await baselineTree(workspace) ?? "HEAD", "--", "node_modules"], signal));
  const installed = await lstat(join(workspace, "node_modules")).catch(error => {
    if (!missingFile(error)) throw error;
  });
  let state = "absent";
  if (tracked) state = "vendored";
  else if (imported) state = installed?.isDirectory() ? "imported" : "removed";
  else if (installed?.isDirectory()) state = "new";
  return { exclude: !tracked && (imported || state === "new"), trailer: trailer + ": " + state };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function rootDependencyInputs(cwd: string) {
  const manifest = await readFile(join(cwd, "package.json"), "utf8").catch(error => {
    if (missingFile(error)) return undefined;
    throw error;
  });
  if (manifest === undefined) return { declared: false, localPaths: [], needsProjectLinks: false };
  const invalidManifest = "검수 리비전의 의존성 명세(package.json)를 읽을 수 없습니다.";
  let pkg: unknown;
  try { pkg = JSON.parse(manifest); }
  catch { throw new SetupError(invalidManifest); }
  if (!isRecord(pkg)) throw new SetupError(invalidManifest);
  const specs = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies, pkg.peerDependencies]
    .filter(isRecord).flatMap(dependencies => Object.values(dependencies));
  const localPaths: string[] = [];
  for (const spec of specs) {
    if (typeof spec !== "string" || !/^(?:file:|link:|\.\.?\/)/u.test(spec)) continue;
    const path = relative(cwd, resolve(cwd, spec.replace(/^(?:file:|link:)/u, "")));
    if (path === ".." || path.startsWith("../") || isAbsolute(path))
      throw new SetupError("검수 리비전 밖의 로컬 의존성은 복원할 수 없습니다.");
    localPaths.push(path ? ":(literal)" + path : ".");
  }
  const workspaces = isRecord(pkg.workspaces) ? pkg.workspaces.packages : pkg.workspaces;
  const hasWorkspaces = Array.isArray(workspaces) && workspaces.length > 0;
  const needsProjectLinks = hasWorkspaces || specs.some(spec => typeof spec === "string" && spec.startsWith("link:"));
  return { declared: specs.length > 0 || hasWorkspaces, localPaths, needsProjectLinks };
}

/** Return true when the runner must obtain approval and install from this revision's Bun lock. */
export async function reviewDependencies(workspace: string, cwd: string, revision: string, signal: AbortSignal) {
  if (await git(cwd, ["ls-tree", "--name-only", revision, "--", "node_modules"], signal)) return false;
  const state = (await git(cwd, ["show", "-s", "--format=%(trailers:key=" + trailer + ",valueonly)", revision], signal)).trim();
  const inputs = await rootDependencyInputs(cwd);
  const base = await baselineTree(workspace);
  const changes = base && await git(cwd, ["diff", "--name-only", "-z", base, revision,
    "--", ...dependencyPaths, ...inputs.localPaths], signal);
  const changed = !base || Boolean(changes);
  // Older snapshots have no trailer; their captured tree is still usable for identical inputs.
  if (!changed && (state === "imported" || !state) &&
      await installDependencies(workspace, cwd, signal, inputs.needsProjectLinks)) return false;

  const files = await git(cwd, ["ls-files", "-z", "--", ...globPaths(["package.json"]), ...lockPaths], signal);
  const paths = files.split("\0").filter(Boolean);
  const noLegacyInstall = !state && !await lstat(workspace + ".dependencies").catch(error => {
    if (!missingFile(error)) throw error;
  });
  const setupFailure = "검수 리비전의 의존성을 복원할 수 없습니다. 프로젝트 루트의 package.json과 일치하는 Bun 잠금 파일이 필요합니다.";
  if (!inputs.declared && (state === "absent" || state === "vendored" || noLegacyInstall)) {
    const changedPaths = changes === undefined ? paths : changes.split("\0");
    if (changedPaths.some(path => path.includes("/") && (basename(path) === "package.json" || lockNames.includes(basename(path)))))
      throw new SetupError(setupFailure);
    return false;
  }
  const locks = paths.filter(path => lockNames.includes(basename(path)));
  if (!paths.includes("package.json") || locks.length !== 1 || !["bun.lock", "bun.lockb"].includes(locks[0]!))
    throw new SetupError(setupFailure);
  return true;
}
