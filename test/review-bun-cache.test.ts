import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageBunReviewCache } from "../src/orchestrator/review-bun-cache";
import { prepareReviewDependencies } from "../src/orchestrator/task-command-check";

const packageName = "@ein/registry-fixture";

async function registryFixture() {
  const releases = await Promise.all(["1.0.0", "2.0.0"].map(async version => {
    const archive = await new Bun.Archive({
      "package/package.json": JSON.stringify({ name: packageName, version }),
    }, { compress: "gzip" }).blob();
    const integrity = "sha512-" + createHash("sha512").update(await archive.bytes()).digest("base64");
    return { version, archive, integrity };
  }));
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    const release = releases.find(item => url.pathname === "/" + item.version + ".tgz");
    if (release) return new Response(release.archive);
    if (decodeURIComponent(url.pathname) !== "/" + packageName) return new Response(null, { status: 404 });
    const versions = Object.fromEntries(releases.map(({ version, integrity }) => [version, {
      name: packageName, version, dist: { tarball: url.origin + "/" + version + ".tgz", integrity },
    }]));
    return Response.json({ name: packageName, "dist-tags": { latest: "2.0.0" }, versions });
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
