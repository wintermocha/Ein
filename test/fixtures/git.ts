import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const fixtureSystemPath = "/usr/bin:/bin";

export function installFixtureGit(bin: string) {
  const git = Bun.which("git", { PATH: fixtureSystemPath });
  if (!git) throw new Error("System Git is required for the worktree fixtures");
  const wrapper = join(bin, "git");
  // Worktree commands strip GIT_* before spawning Git. Isolate at the executable
  // boundary, and supply a reflog identity so Git never looks up the host name.
  writeFileSync(wrapper, `#!/bin/sh
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TEMPLATE_DIR=
exec '${git.replaceAll("'", "'\\''")}' -c user.name=Fixture -c user.email=fixture@example.test -c core.hooksPath=/dev/null -c commit.gpgSign=false "$@"
`, { mode: 0o700 });
  return (cwd: string, ...args: string[]) => execFileSync(wrapper, args, {
    cwd, env: { HOME: dirname(bin), PATH: bin }, encoding: "utf8",
  }).trimEnd();
}
