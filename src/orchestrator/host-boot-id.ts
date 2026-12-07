import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const bootUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let cachedBootId: string | undefined;

export function hostBootId(): string | null {
  if (cachedBootId) return cachedBootId;
  let value: string;
  try {
    switch (process.platform) {
      case "darwin":
        value = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
          encoding: "utf8", timeout: 1000, maxBuffer: 1024, stdio: ["ignore", "pipe", "ignore"],
        });
        break;
      case "linux":
        value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
        break;
      default:
        return null;
    }
  } catch {
    return null;
  }
  const id = value.trim().toLowerCase();
  if (!bootUuid.test(id)) return null;
  cachedBootId = id;
  return id;
}
