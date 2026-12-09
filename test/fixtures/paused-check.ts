import { renameSync } from "node:fs";

async function pause() {
  // lint-ratchet: delay-fixture -- the paused check must outlive the test so that only the owner's decision ends it
  await Bun.sleep(30000);
}

await Bun.write("check.pid.tmp", String(process.pid));
renameSync("check.pid.tmp", "check.pid");
await pause();
