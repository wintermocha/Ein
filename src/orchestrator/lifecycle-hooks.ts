import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import { redactCredentials } from "../redaction";

type Templates = NonNullable<Config["hooks"]>;
type Status = "done" | "running" | "verifying" | "lost" | "held";
const hookNames = {
  done: "onTaskDone", running: "onTaskReport", verifying: "onTaskReport",
  lost: "onSessionLost", held: "onTaskHeld",
} as const satisfies Record<Status, keyof Templates>;

export type HookEvent = {
  readonly taskId: string;
  readonly attempt: number;
  readonly project: string | null;
  readonly status: Status;
  readonly text: string;
  readonly transition?: string;
};

export type LifecycleRecorder = Pick<LifecycleHooks, "record">;

export class LifecycleHooks {
  constructor(private readonly db: Database, private readonly templates: Templates,
    private readonly signal?: AbortSignal) {
    db.exec(`CREATE TABLE IF NOT EXISTS lifecycle_hook_claims (
      transition TEXT PRIMARY KEY, token TEXT NOT NULL
    ) WITHOUT ROWID`);
  }

  record(event: HookEvent): void {
    const argv = this.templates[hookNames[event.status]];
    if (!argv || this.signal?.aborted) return;
    const key = JSON.stringify([event.taskId, event.attempt, event.status, event.transition ?? null]);
    const token = randomUUID();
    try {
      const inserted = this.db.query(`INSERT INTO lifecycle_hook_claims VALUES (?, ?)
        ON CONFLICT(transition) DO NOTHING`).run(key, token);
      if (!inserted.changes) return;
    } catch (error) {
      // lint-ratchet: fail-open -- An unavailable claim must not allow an untracked execution.
      if (error instanceof Error) return;
      throw error;
    }
    // The caller can be inside nested SQLite transactions. Only a committed
    // reservation with this exact token can start the background process.
    setImmediate(() => { void this.run(argv, event, { key, token }); });
  }

  private async run([command, ...args]: NonNullable<Templates[keyof Templates]>, event: HookEvent,
    claim: { readonly key: string; readonly token: string }): Promise<void> {
    try {
      if (this.signal?.aborted) return;
      if (!this.db.query("SELECT 1 FROM lifecycle_hook_claims WHERE transition = ? AND token = ?")
        .get(claim.key, claim.token)) return;
      const values: ReadonlyMap<string, string> = new Map([
        ["{taskId}", event.taskId],
        ["{project}", event.project ?? ""],
        ["{status}", event.status],
        ["{text}", redactCredentials(event.text).replaceAll("\0", "\uFFFD")],
      ]);
      const substitute = (arg: string) => {
        return arg.replace(/\{(?:taskId|project|status|text)\}/gu, field => values.get(field) ?? field);
      };
      const { HOME, PATH, LANG, TMPDIR } = process.env;
      const processHandle = Bun.spawn({
        cmd: [command, ...args.map(substitute)], stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { HOME, PATH, LANG, TMPDIR },
        timeout: 2_000, killSignal: "SIGKILL", ...(this.signal && { signal: this.signal }),
      });
      await processHandle.exited;
    } catch (error) {
      // lint-ratchet: fail-open -- Never leak command arguments or interrupt Slack delivery.
      if (error instanceof Error) return;
      throw error;
    }
  }
}
