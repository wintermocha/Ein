import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ReceiverState } from "../src/state";
import { receiverReady } from "../src/slack/live";

const ready = receiverReady.listen + "\n";

async function listen(config: string, delivery: "crash" | "resume" | "redeliver") {
  const child = Bun.spawn([
    process.execPath, "--no-env-file", "--preload", "./test/fixtures/local-slack.ts", "src/cli.ts", "listen",
  ], {
    env: {
      EIN_CONFIG: config, EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test",
      LOCAL_DELIVERY: delivery, HOME: dirname(config),
    },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 3000,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { out, err, code };
}

test("listen durably accepts an event before ACK and delivers it once across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-live-"));
  const config = join(dir, "config.json");
  writeFileSync(config, JSON.stringify({
    team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
    watchChannels: [], stateFile: "state.sqlite",
  }));
  try {
    // The peer exits the first process inside its ACK handler, before stdout can drain.
    expect(await listen(config, "crash")).toEqual({ code: 42, out: "", err: ready });
    const line = 'INBOUND dm DTEST 1000000000.000001 1000000000.000001 UOWNER "hello"\n';
    expect(await listen(config, "resume")).toEqual({ code: 0, out: line, err: ready });
    expect(await listen(config, "redeliver")).toEqual({ code: 0, out: "", err: ready });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receiver startup honors configured retention rather than the default cutoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ein-live-retention-"));
  const path = join(dir, "state.sqlite");
  const config = join(dir, "config.json");
  try {
    new ReceiverState(path, "TTEST", "UBOT").close();
    {
      using db = new Database(path, { strict: true });
      db.exec(`INSERT INTO threads (channel, threadTs, updatedAt) VALUES
        ('COLD', '1.000001', (unixepoch() - 5 * 86400) * 1000),
        ('CFRESH', '1.000001', unixepoch() * 1000)`);
    }
    const base = { team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
      watchChannels: [], stateFile: "state.sqlite" };
    writeFileSync(config, JSON.stringify(base));
    expect(await listen(config, "resume")).toEqual({ code: 0, out: "", err: ready });
    using db = new Database(path, { strict: true });
    expect(db.query("SELECT channel FROM threads ORDER BY channel").values()).toEqual([["CFRESH"], ["COLD"]]);

    writeFileSync(config, JSON.stringify({ ...base, retentionDays: 2 }));
    expect(await listen(config, "resume")).toEqual({ code: 0, out: "", err: ready });
    expect(db.query("SELECT channel FROM threads ORDER BY channel").values()).toEqual([["CFRESH"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
