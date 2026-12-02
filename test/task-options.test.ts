import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../src/cli.ts");

test("one Codex selection reaches the worker, reports rejection, and preserves the folder runner", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ein-task-options-"));
  const env = { PATH: directory, HOME: directory, EIN_HOME: join(directory, "ein"),
    EIN_CONFIG: join(directory, "config.json") };
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      cwd: directory, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };
  try {
    writeFileSync(env.EIN_CONFIG, JSON.stringify({ models: { claude: "folder-model", codex: "other-model" } }));
    writeFileSync(join(directory, "claude"), `#!${process.execPath}
if (!process.argv.includes("folder-model")) process.exit(4);
console.log("folder:" + await Bun.stdin.text());
`, { mode: 0o700 });
    writeFileSync(join(directory, "codex"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("mcp")) { console.log("[]"); process.exit(0); }
if (!args.includes("gpt-6.2-astra") || !args.includes('model_reasoning_effort="ultra"')) process.exit(7);
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"codex:" + await Bun.stdin.text()}}));
console.log(JSON.stringify({type:"turn.completed"}));
`, { mode: 0o700 });
    expect((await run("orchestration", "enable", "claude")).code).toBe(0);
    const selected = await run("task", "--runner", "codex", "--model", "gpt-6.2-astra", "--effort", "ultra", "이번 분석");
    expect(selected.code).toBe(0);
    expect(selected.out).toBe("codex:이번 분석\n");
    for (const choice of ["codex", "gpt-6.2-astra", "ultra"]) expect(selected.err).toContain(choice);
    const denied = await run("task", "--runner", "codex", "--model", "unavailable-model", "--effort", "ultra", "분석");
    expect(denied.code).toBe(1);
    expect(denied.out).toBe("");
    expect(denied.err).toContain("unavailable-model");
    expect((await run("task", "다음 요청")).out).toBe("folder:다음 요청\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
