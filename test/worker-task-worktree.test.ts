import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");

test("concurrent worktree tasks preserve a dirty parent and report reviewable changes even on failure", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ein-task-worktrees-")));
  const cwd = join(root, "parent");
  const bin = join(root, "bin");
  const env = {
    PATH: bin + ":" + process.env.PATH, HOME: root, EIN_HOME: join(root, "Ein's home"),
    EIN_CONFIG: join(root, "config"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  function git(directory: string, ...args: string[]) {
    return execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trimEnd();
  }
  async function ein(args: string[], stdin = "") {
    const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      cwd, env, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: 10_000,
    });
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    return { code, out, err };
  }
  function parentState() {
    return {
      head: git(cwd, "rev-parse", "HEAD"), branch: git(cwd, "branch", "--show-current"),
      staged: git(cwd, "diff", "--cached"), unstaged: git(cwd, "diff"),
      status: git(cwd, "status", "--porcelain"), privateNote: readFileSync(join(cwd, "local.txt"), "utf8"),
    };
  }
  const untracked = "worker's note.txt";
  try {
    mkdirSync(cwd);
    mkdirSync(bin);
    git(cwd, "init", "-q", "-b", "parent");
    git(cwd, "config", "user.name", "Ein");
    git(cwd, "config", "user.email", "ein@example.test");
    writeFileSync(join(cwd, "tracked.txt"), "base\n");
    git(cwd, "add", "tracked.txt");
    git(cwd, "commit", "-qm", "base");
    writeFileSync(join(cwd, "tracked.txt"), "parent index\n");
    git(cwd, "add", "tracked.txt");
    writeFileSync(join(cwd, "tracked.txt"), "parent working copy\n");
    writeFileSync(join(cwd, "local.txt"), "private\n");
    const before = parentState();

    writeFileSync(join(bin, "claude"), `#!${process.execPath}
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const task = await Bun.stdin.text();
if (readFileSync("tracked.txt", "utf8") !== "base\\n" || existsSync("local.txt")) process.exit(8);
writeFileSync(process.env.HOME + "/" + task + ".cwd", process.cwd());
writeFileSync("tracked.txt", task + " edit\\n");
writeFileSync(${JSON.stringify(untracked)}, task + " note\\n");
console.log("answer " + task);
if (task === "failed") process.exit(7);
`, { mode: 0o700 });
    const enabled = await ein(["orchestration", "enable", "claude"]);
    expect(enabled.code, enabled.err).toBe(0);
    const [success, failure] = await Promise.all([
      ein(["task", "--runner", "claude", "--worktree", "succeeded"]), ein(["task", "--worktree"], "failed"),
    ]);
    expect(success.code, success.err).toBe(0);
    expect(success.out).toBe("answer succeeded\n");
    expect(failure.code).toBe(1);
    expect(failure.out).toBe("");
    expect(failure.err).toContain("claude task failed (7)");
    expect(parentState()).toEqual(before);
    const branches = new Set<string>(["parent"]);
    const directories = new Set<string>([cwd]);
    for (const [task, { err }] of [["succeeded", success], ["failed", failure]] as const) {
      const child = readFileSync(join(root, task + ".cwd"), "utf8");
      const branch = git(child, "symbolic-ref", "--short", "HEAD");
      expect(git(child, "rev-parse", "HEAD")).toBe(before.head);
      expect(git(cwd, "worktree", "list", "--porcelain")).toContain("worktree " + child + "\n");
      branches.add(branch);
      directories.add(child);
      expect(err).toContain("Base: " + before.head);
      expect(err).toContain("Branch: " + branch);
      expect(err).toContain("Worktree: " + child);
      const summary = err.split(/^Changes:\n/m)[1];
      expect(summary).toContain("tracked.txt");
      expect(summary).toContain(untracked);
      for (const [label, content] of [["Diff", " edit"], ["Untracked diff", " note"]]) {
        const command = err.match(new RegExp("^" + label + ": (.+)$", "m"))?.[1];
        if (!command) throw new Error("Missing " + label + " command in " + err);
        const review = Bun.spawnSync(["sh", "-c", command], { cwd, env });
        // git diff --no-index exits 1 when it finds changes.
        expect([0, 1]).toContain(review.exitCode);
        expect(review.stdout.toString()).toContain("+" + task + content + "\n");
      }
    }
    expect(branches.size).toBe(3);
    expect(directories.size).toBe(3);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);
