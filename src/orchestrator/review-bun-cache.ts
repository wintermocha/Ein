import { lstat, mkdir, readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { SetupError } from "../config";
import { copyProject, missingFile } from "./task-files";

const npmResolution = /^((?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*)@(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?(?:\+[a-z0-9.-]+)?)$/iu;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function existingRealpath(path: string) {
  return realpath(path).catch(error => { if (!missingFile(error)) throw error; });
}

function registryPackage(row: unknown) {
  if (!Array.isArray(row) || typeof row[0] !== "string" || typeof row[1] !== "string" ||
      typeof row[3] !== "string" || !/^sha(?:1|256|384|512)-/u.test(row[3])) return;
  const resolution = npmResolution.exec(row[0]);
  if (!resolution) return;
  const registry = row[1] ? URL.parse(row[1]) : new URL("https://registry.npmjs.org");
  if (!registry || !["http:", "https:"].includes(registry.protocol)) return;
  return { name: resolution[1]!, version: resolution[2]!, hostname: registry.hostname };
}

async function copyCachedPackage(cache: string, dest: string, pkg: NonNullable<ReturnType<typeof registryPackage>>, signal: AbortSignal) {
  const { name, version, hostname } = pkg;
  const group = join(cache, dirname(name));
  if (await existingRealpath(group) !== group) return;
  const suffix = (hostname === "registry.npmjs.org" ? "" : "@@" + hostname) + "@@@1";
  const label = basename(name) + "@";
  let entries = [label + version + suffix];
  // Bun hashes prerelease/build identifiers in cache directories. Match the exact manifest
  // version before importing a candidate and let Bun look up its native directory name.
  const base = version.split(/[-+]/u, 1)[0]!;
  if (version !== base) {
    const prefix = label + base + version.charAt(base.length);
    entries = (await readdir(group)).filter(key => key.startsWith(prefix) && key.endsWith(suffix) &&
      key.indexOf("@", label.length) === key.length - suffix.length);
  }
  for (const key of entries) {
    signal.throwIfAborted();
    const source = join(group, key);
    if (await existingRealpath(source) !== source) continue;
    const manifest = join(source, "package.json");
    if (await existingRealpath(manifest) !== manifest || !(await lstat(manifest)).isFile()) continue;
    const meta = await readFile(manifest, "utf8");
    let identity: unknown;
    try { identity = JSON.parse(meta); }
    catch { continue; }
    if (!record(identity) || identity.name !== name || identity.version !== version) continue;
    const target = join(dest, dirname(name), key);
    await mkdir(target, { recursive: true, mode: 0o700 });
    await copyProject(source, target, signal);
  }
}

/** Seed the private installer home from the receiver's Bun cache, using only registry entries in this revision. */
export async function stageBunReviewCache(cwd: string, destinationCache: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const lock = join(cwd, "bun.lock");
  if (!(await lstat(lock).catch(error => { if (!missingFile(error)) throw error; }))?.isFile()) return;
  const configured = process.env.BUN_INSTALL_CACHE_DIR ?? join(process.env.BUN_INSTALL ?? join(homedir(), ".bun"), "install", "cache");
  if (!isAbsolute(configured)) return;
  const cache = await existingRealpath(configured);
  if (!cache) return;
  let document: unknown;
  try { document = Bun.JSONC.parse(await readFile(lock, { encoding: "utf8", signal })); }
  catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof SyntaxError)) throw error;
    throw new SetupError("검수 리비전의 Bun 잠금 파일을 읽을 수 없습니다.");
  }
  if (!record(document) || !record(document.packages)) return;
  const copied = new Set<string>();
  for (const entry of Object.values(document.packages)) {
    signal.throwIfAborted();
    const pkg = registryPackage(entry);
    if (!pkg) continue;
    const key = JSON.stringify(pkg);
    if (copied.has(key)) continue;
    copied.add(key);
    await copyCachedPackage(cache, destinationCache, pkg, signal);
  }
}
