import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function historyFixture(sniffer: string) {
  const home = mkdtempSync(join(tmpdir(), "ein-history-"));
  const env = {
    HOME: home, PATH: home, EIN_HOME: join(home, "ein"), EIN_CONFIG: join(home, "config.json"),
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"),
  };
  function put(name: string, text: string, mode = 0o600) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
  }
  put("ein/bin/sniffer", `#!${process.execPath}\n${sniffer}`, 0o700);
  const argv = (entry: string[]) => [process.execPath, "--no-env-file", ...entry, "history", "search", "--query", "needle"];
  return {
    home, put,
    run(prelude?: string) {
      const entry = prelude ? ["-e", prelude, "ein"] : ["src/cli.ts"];
      return Bun.spawnSync(argv(entry), { env, timeout: 8_000, killSignal: "SIGKILL" });
    },
    start() {
      return Bun.spawn(argv(["src/cli.ts"]), { env, stdout: "pipe", stderr: "pipe" });
    },
    [Symbol.dispose]() { rmSync(home, { recursive: true, force: true }); },
  };
}
