import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/orchestrator/git-worktree";
import { taskSpec } from "../src/orchestrator/task-spec";
import type { VerificationTask } from "../src/orchestrator/verification-ledger";
import { snapshot } from "../src/orchestrator/task-workspace";

const identity = ["-c", "user.name=Fixture", "-c", "user.email=test@localhost"];

async function withWorkspace(run: (cwd: string, snapshotRevision: () => Promise<string>) => Promise<void>) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "ein-snapshot-links-")));
  try {
    const task: VerificationTask = { id: "fixture", receipt: "attached", attempt: 1, runner: "codex", feedback: "", main: null,
      cwd, spec: taskSpec.parse({ goal: "Review files", criteria: ["check links"] }), request: "Review files" };
    await git(cwd, ["init", "--quiet", "-b", "codex/ein-task-fixture"]);
    await git(cwd, [...identity, "commit", "--allow-empty", "-qm", "base"]);
    await run(cwd, () => snapshot(task, cwd, AbortSignal.timeout(5000)));
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

test("snapshot skips links inside excluded dependencies and still validates links from project files", () => withWorkspace(async (cwd, snapshotRevision) => {
  const modules = join(cwd, "node_modules");
  await mkdir(join(modules, ".bin"), { recursive: true });
  await symlink("../removed/tool", join(modules, ".bin/tool"));
  await symlink("../..", join(modules, "external"));
  await writeFile(join(cwd, "result"), "ready");
  const revision = await snapshotRevision();
  expect(await git(cwd, ["ls-tree", "--name-only", revision])).toBe("result");
  await symlink("node_modules/external", join(cwd, "project-link"));
  await git(cwd, ["add", "--", "project-link"]);
  await expect(snapshotRevision()).rejects.toThrow(/작업 폴더 밖/u);
}));

test.each(["node_modules", "packages/app/node_modules"])("snapshot rejects broken links in tracked %s", folder => withWorkspace(async (cwd, snapshotRevision) => {
  await mkdir(join(cwd, folder), { recursive: true });
  await writeFile(join(cwd, folder, "vendored"), "tracked");
  await git(cwd, ["add", "--force", "--", folder]);
  await git(cwd, [...identity, "commit", "-qm", "vendor dependency"]);
  // The nested case also has an excluded root installation.
  await mkdir(join(cwd, "node_modules"), { recursive: true });
  await symlink("removed", join(cwd, folder, "broken"));
  await expect(snapshotRevision()).rejects.toThrow(/끊어진 심볼릭 링크/u);
}));
