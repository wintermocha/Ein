import { expect, test } from "bun:test";
import { foregroundAgent, processGroup } from "../src/herdr/foreground-agent";

// Shape of `herdr pane process-info` for a native Claude Code 2.1.346 install, whose
// executable is ~/.local/share/claude/versions/2.1.346 started through the `claude` link.
function pane(processes: { name: string; argv0?: string }[]) {
  return processGroup.parse({
    pane_id: "w1:p2", shell_pid: 93314, foreground_process_group_id: 94213,
    foreground_processes: processes.map((p, i) => ({ pid: 94213 + i, cwd: "/fictional/project", ...p })),
  });
}

test("a native Claude install named by its version is the claude foreground agent", () => {
  const group = pane([{ name: "2.1.346", argv0: "claude" }]);
  expect(foregroundAgent(group, "w1:p2", "claude")?.pid).toBe(94213);
  expect(foregroundAgent(pane([{ name: "2.1.346", argv0: "/Users/fictional/.local/bin/claude" }]), "w1:p2", "claude")).toBeDefined();
});

test.each([
  ["another program's argv0", [{ name: "2.1.346", argv0: "python3" }], "claude"],
  ["a version name without argv0", [{ name: "2.1.346" }], "claude"],
  ["a non-version name", [{ name: "node", argv0: "claude" }], "claude"],
  ["the codex runner", [{ name: "0.140.0", argv0: "codex" }], "codex"],
  ["two candidates", [{ name: "2.1.346", argv0: "claude" }, { name: "claude" }], "claude"],
] as const)("%s is not accepted as the native agent", (_, processes, runner) => {
  expect(foregroundAgent(pane([...processes]), "w1:p2", runner)).toBeUndefined();
});
