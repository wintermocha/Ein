import { basename } from "node:path";
import { z } from "zod";

export const processGroup = z.object({
  pane_id: z.string(), shell_pid: z.number().int().positive().nullish(), foreground_process_group_id: z.number().int().positive(),
  foreground_processes: z.array(z.object({
    pid: z.number().int().positive(), name: z.string(), argv0: z.string().nullish(), argv: z.array(z.string()).nullish(), cwd: z.string().nullish(),
  })),
});

export function foregroundAgent(group: z.infer<typeof processGroup>, paneId: string, runner: "claude" | "codex") {
  if (group.pane_id !== paneId || group.foreground_process_group_id === group.shell_pid) return;
  const matches = (name: string) => runner === "claude" ? basename(name) === "claude" :
    /^(?:codex|codex-(?:aarch64|x86_64)-(?:apple-darwin|unknown-linux-(?:musl|gnu)))$/.test(basename(name));
  // Claude's native install runs ~/.local/share/claude/versions/<version>: the process
  // is named by that version while argv0 stays "claude".
  const nativeClaude = (p: z.infer<typeof processGroup>["foreground_processes"][number]) =>
    runner === "claude" && /^\d+\.\d+\.\d+$/.test(p.name) && !!p.argv0 && basename(p.argv0) === "claude";
  const candidates = group.foreground_processes.filter(p => matches(p.name) || nativeClaude(p) ||
    (p.argv0 && p.name.length === 15 && basename(p.argv0).startsWith(p.name) && matches(p.argv0)));
  if (candidates.length === 1) return candidates[0];
}
