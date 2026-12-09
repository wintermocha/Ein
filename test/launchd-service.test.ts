import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function runService(home: string, action: string, bootoutFailure = false) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "src/cli.ts", "service", action], {
    env: {
      HOME: home, PATH: home, EIN_CONFIG: "config & custom.json", EIN_HOME: "~/Ein Home",
      EIN_TEST_UID: String(process.getuid?.()), EIN_TEST_BOOTOUT_FAILURE: bootoutFailure ? "1" : "0",
      EIN_APP_TOKEN: "xapp-not-for-plist",
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 3_000,
  });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

test.skipIf(process.platform !== "darwin" || process.getuid?.() === 0)(
  "service installs a login LaunchAgent, shows status and logs, restarts, and unloads before removal",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "ein-launchd-&-"));
    const plist = join(home, "Library", "LaunchAgents", "com.wintermocha.ein.orchestrate.plist");
    const logs = join(home, "Library", "Logs", "ein");
    try {
      const executable = join(home, "launchctl");
      copyFileSync(new URL("./fixtures/launchctl.sh", import.meta.url), executable);
      chmodSync(executable, 0o700);
      expect(await runService(home, "install")).toMatchObject({ code: 0, err: "" });
      const xml = readFileSync(plist, "utf8");
      expect(xml).toMatch(/<key>ProgramArguments<\/key><array><string>\/[^<]+<\/string>.*<string>orchestrate<\/string><\/array>/u);
      expect(xml).toContain("<key>RunAtLoad</key><true/>");
      expect(xml).toContain("<key>KeepAlive</key><true/>");
      expect(xml).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>");
      expect(xml).toContain("<key>EIN_CONFIG</key><string>");
      expect(xml).toContain("config &amp; custom.json</string>");
      expect(xml).not.toContain("xapp-not-for-plist");
      expect(statSync(plist).mode & 0o777).toBe(0o600);
      expect(statSync(logs).mode & 0o777).toBe(0o700);
      expect((await runService(home, "status")).out).toContain("pid = 100");
      expect(await runService(home, "restart")).toMatchObject({ code: 0, err: "" });
      expect((await runService(home, "status")).out).toContain("pid = 101");

      writeFileSync(join(logs, "orchestrate.stdout.log"), `old output\n${"padding\n".repeat(9_000)}first output\n`);
      writeFileSync(join(logs, "orchestrate.stderr.log"), "failed with xapp-replace-me\n");
      const output = await runService(home, "logs");
      expect(output.code).toBe(0);
      expect(output.out).toContain("first output");
      expect(output.out).not.toContain("old output");
      expect(output.out).toContain("failed with [REDACTED]");

      expect((await runService(home, "uninstall", true)).code).toBe(1);
      expect(existsSync(plist)).toBe(true);
      expect(await runService(home, "uninstall")).toMatchObject({ code: 0, err: "" });
      expect(existsSync(plist)).toBe(false);
      expect((await runService(home, "status")).out).not.toContain("state = running");
      expect((await runService(home, "restart")).code).toBe(1);
      expect(existsSync(join(logs, "orchestrate.stdout.log"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);
