import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageBunReviewCache } from "../src/orchestrator/review-bun-cache";
import { bunDependencyInstall, prepareReviewDependencies, runCommandCheck } from "../src/orchestrator/task-command-check";

const packageName = "@ein/registry-fixture";

type RegistryManifest = {
  name: string;
  version: string;
  os?: string[];
  cpu?: string[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

async function registryFixture(manifests: RegistryManifest[] = ["1.0.0", "2.0.0"].map(version => ({ name: packageName, version }))) {
  const releases = await Promise.all(manifests.map(async manifest => {
    const archive = await new Bun.Archive({
      "package/package.json": JSON.stringify(manifest),
    }, { compress: "gzip" }).blob();
    const integrity = "sha512-" + createHash("sha512").update(await archive.bytes()).digest("base64");
    return { manifest, archive, integrity, path: `/${manifest.name}/${manifest.version}.tgz` };
  }));
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    const release = releases.find(item => item.path === path);
    if (release) return new Response(release.archive);
    const name = path.slice(1);
    const matches = releases.filter(item => item.manifest.name === name);
    if (!matches.length) return new Response(null, { status: 404 });
    const versions = Object.fromEntries(matches.map(({ manifest, integrity, path }) => [manifest.version, {
      ...manifest, dist: { tarball: url.origin + path, integrity },
    }]));
    return Response.json({ name, "dist-tags": { latest: matches.at(-1)!.manifest.version }, versions });
  } });
}

test.skipIf(process.platform !== "darwin")("offline verification installs the locked registry version and holds a cache miss", async () => {
  const root = await mkdtemp(join(tmpdir(), "ein-registry-check-"));
  const worker = join(root, "worker"), review = join(root, "review"), cache = join(root, "host-cache");
  const previousCache = process.env.BUN_INSTALL_CACHE_DIR;
  const signal = AbortSignal.timeout(10_000);
  try {
    await mkdir(worker);
    await mkdir(review);
    process.env.BUN_INSTALL_CACHE_DIR = cache;
    const registry = await registryFixture();
    try {
      await writeFile(join(worker, "bunfig.toml"), "[install]\nregistry = " + JSON.stringify(registry.url.origin));
      for (const version of ["1.0.0", "2.0.0"]) {
        await writeFile(join(worker, "package.json"), JSON.stringify({ dependencies: { [packageName]: version } }));
        const setup = Bun.spawn([process.execPath, "install", "--ignore-scripts"], {
          cwd: worker, env: { HOME: root, BUN_INSTALL_CACHE_DIR: cache }, stderr: "pipe", stdout: "ignore", signal,
        });
        expect(await setup.exited, await new Response(setup.stderr).text()).toBe(0);
      }
    } finally { await registry.stop(true); }
    for (const file of ["package.json", "bun.lock", "bunfig.toml"])
      await copyFile(join(worker, file), join(review, file));
    const cacheMarker = "unrelated-host-entry";
    await writeFile(join(cache, cacheMarker), "only in host cache");
    await prepareReviewDependencies(review, signal);
    expect(await Bun.file(join(review, "node_modules", packageName, "package.json")).json()).toMatchObject({ version: "2.0.0" });
    const stagedCache = join(root, "staged-cache");
    await mkdir(stagedCache);
    await stageBunReviewCache(review, stagedCache, signal);
    const staged = await readdir(stagedCache, { recursive: true });
    expect(staged.some(path => path.includes("registry-fixture@2.0.0"))).toBe(true);
    expect(staged.some(path => path.includes("1.0.0") || path.includes(cacheMarker))).toBe(false);
    await rm(join(review, "node_modules"), { recursive: true });
    // Keep the older version and registry metadata to ensure neither satisfies the frozen lock.
    const scope = join(cache, "@ein");
    const current = (await readdir(scope)).find(entry => entry.startsWith("registry-fixture@2.0.0"));
    if (!current) throw new Error("Bun did not cache the locked version");
    await rename(join(scope, current), join(root, "removed-package"));
    await expect(prepareReviewDependencies(review, signal)).rejects.toThrow(/의존성/u);
  } finally {
    if (previousCache === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
    else process.env.BUN_INSTALL_CACHE_DIR = previousCache;
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("offline verification holds when Bun skips a locked native optional dependency for this host", async () => {
  const root = await mkdtemp(join(tmpdir(), "ein-optional-registry-"));
  const worker = join(root, "worker"), review = join(root, "review"), cache = join(root, "cache");
  const native = "ein-darwin-native", linux = "ein-linux-native", otherCpu = "ein-other-cpu", version = "1.0.0";
  const previousCache = process.env.BUN_INSTALL_CACHE_DIR;
  const signal = AbortSignal.timeout(10_000);
  try {
    await mkdir(worker);
    await mkdir(review);
    process.env.BUN_INSTALL_CACHE_DIR = cache;
    const registry = await registryFixture([
      { name: packageName, version, optionalDependencies: { [native]: version, [linux]: version, [otherCpu]: version } },
      { name: native, version, os: ["darwin"], cpu: [process.arch] },
      { name: otherCpu, version, os: ["darwin"], cpu: [process.arch === "arm64" ? "x64" : "arm64"] },
      { name: linux, version, os: ["linux"], dependencies: { "ein-linux-helper": version } },
      { name: "ein-linux-helper", version },
    ]);
    try {
      await writeFile(join(worker, "bunfig.toml"), "[install]\nregistry = " + JSON.stringify(registry.url.origin));
      await writeFile(join(worker, "package.json"), JSON.stringify({ dependencies: { [packageName]: version } }));
      const setup = Bun.spawn([process.execPath, "install", "--ignore-scripts"], {
        cwd: worker, env: { HOME: root, BUN_INSTALL_CACHE_DIR: cache }, stderr: "pipe", stdout: "ignore", signal,
      });
      expect(await setup.exited, await new Response(setup.stderr).text()).toBe(0);
    } finally { await registry.stop(true); }
    expect(await Bun.file(join(worker, "node_modules", native, "package.json")).json()).toMatchObject({ name: native, version });
    for (const file of ["package.json", "bun.lock", "bunfig.toml"])
      await copyFile(join(worker, file), join(review, file));
    await prepareReviewDependencies(review, signal);
    const manifestPath = (name: string) => join(review, "node_modules", name, "package.json");
    expect(await Bun.file(manifestPath(native)).json()).toMatchObject({ name: native, version });
    expect(await Bun.file(manifestPath(linux)).exists()).toBe(false);
    expect(await Bun.file(manifestPath(otherCpu)).exists()).toBe(false);
    expect(await Bun.file(manifestPath("ein-linux-helper")).exists()).toBe(false);
    await rm(join(review, "node_modules"), { recursive: true });
    const current = (await readdir(cache)).find(entry => entry.startsWith(native + "@" + version));
    if (!current) throw new Error("Bun did not cache the applicable optional package");
    await rm(join(cache, current), { recursive: true });
    const installation = await runCommandCheck(review, bunDependencyInstall, signal);
    expect(installation.exitCode).toBe(0);
    expect(await Bun.file(manifestPath(packageName)).json()).toMatchObject({ name: packageName, version });
    expect(await Bun.file(manifestPath(native)).exists()).toBe(false);
    await rm(join(review, "node_modules"), { recursive: true });
    await expect(prepareReviewDependencies(review, signal)).rejects.toThrow(/의존성/u);
  } finally {
    if (previousCache === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
    else process.env.BUN_INSTALL_CACHE_DIR = previousCache;
    await rm(root, { recursive: true, force: true });
  }
});
