import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { z } from "zod";
import { SetupError, type Runner } from "../config";
import type { WorkerObserver } from "./worker-process";

const textBlock = z.object({ type: z.literal("text"), text: z.string() });
const itemMessage = z.object({ type: z.literal("agent_message"), text: z.string() });
const count = z.int().nonnegative();
const apiUsage = z.object({
  input_tokens: count, output_tokens: count,
  cache_read_input_tokens: count.optional(), cache_creation_input_tokens: count.optional(),
});
const omoUsage = z.object({ totalTokens: count }).transform(u => u.totalTokens)
  .or(z.object({ input: count, output: count, cacheRead: count, cacheWrite: count })
    .transform(u => u.input + u.output + u.cacheRead + u.cacheWrite));
const message = z.object({
  role: z.literal("assistant"), stopReason: z.string(), content: z.array(z.unknown()), usage: z.unknown().optional(),
});
const eventType = z.looseObject({ type: z.string() });
const claudeResult = z.object({ result: z.string(), is_error: z.boolean(), subtype: z.literal("success") });
const partialAssistant = z.object({ id: z.string(), usage: z.unknown() });
const deltaEvent = z.object({ delta: z.string().min(1) });
const progressTypes = {
  codex: new Set(["thread.started", "turn.started", "item.started", "item.updated", "item.completed", "turn.completed"]),
  omo: new Set(["agent_start", "turn_start", "message_start", "message_update", "message_end",
    "tool_execution_start", "tool_execution_update", "tool_execution_end", "turn_end", "agent_end"]),
};

function apiTokens(value: unknown, cache: boolean): number | null {
  const usage = apiUsage.safeParse(value);
  if (!usage.success) return null;
  const u = usage.data;
  // Codex input already includes cached input. Claude reports cache reads and writes separately.
  return u.input_tokens + u.output_tokens + (cache ? (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : 0);
}

export async function finalReply(runner: Runner, stream: Readable, onProgress: (type: string) => void, observer?: WorkerObserver) {
  if (runner === "claude" && !observer) return text(stream);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  stream.once("close", () => lines.close());
  let reply = "";
  let complete = false;
  let hasUsage = false;
  let reported = 0;
  const assistantUsage = new Map<string, number>();
  let previousOutput = "";
  function changed(value: unknown) {
    if (!observer || !value) return;
    const output = JSON.stringify(value);
    if (output !== previousOutput) observer.progress();
    previousOutput = output;
  }
  function usage(value: number | null) {
    hasUsage = true;
    reported += value ?? 0;
    observer?.usage(value);
  }
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let event: unknown;
      try { event = JSON.parse(line); }
      catch { throw new SetupError(`Invalid ${runner} task output.`); }
      const parsed = eventType.safeParse(event);
      if (!parsed.success) {
        if (runner !== "omo") throw new SetupError(`Invalid ${runner} task output.`);
        continue;
      }
      const e = parsed.data;
      if (runner !== "claude" && progressTypes[runner].has(e.type)) onProgress(e.type);
      switch (runner) {
        case "codex": {
          if (e.type === "turn.failed") throw new SetupError("Codex task failed before completion.");
          if (e.type === "turn.completed") {
            complete = true;
            usage(apiTokens(e.usage, false));
          }
          if (e.type.startsWith("item.")) changed(e.item);
          if (e.type === "item.completed") {
            const result = itemMessage.safeParse(e.item);
            if (result.success) reply = result.data.text;
          }
          break;
        }
        case "omo": {
          if ((e.type === "message_update" && deltaEvent.safeParse(e.assistantMessageEvent).success) ||
              ((e.type === "tool_execution_start" || e.type === "tool_execution_end") && e.toolName)) observer?.progress();
          if (e.type === "tool_execution_update") changed(e.partialResult);
          if (e.type !== "message_end") break;
          const result = message.safeParse(e.message);
          if (!result.success) break;
          observer?.progress();
          const u = omoUsage.safeParse(result.data.usage);
          usage(u.success ? u.data : null);
          const { stopReason, content } = result.data;
          complete = stopReason === "stop";
          reply = complete ? content.flatMap(block => {
            const parsed = textBlock.safeParse(block);
            return parsed.success ? [parsed.data.text] : [];
          }).join("\n") : "";
          break;
        }
        case "claude": {
          if (e.type === "assistant" || e.type === "user") changed(e.message);
          if (e.type === "assistant") {
            const m = partialAssistant.safeParse(e.message);
            if (!m.success) break;
            const tokens = apiTokens(m.data.usage, true);
            const previous = assistantUsage.get(m.data.id) ?? 0;
            if (tokens !== null && tokens > previous) {
              assistantUsage.set(m.data.id, tokens);
              usage(tokens - previous);
            }
          }
          if (e.type !== "result") break;
          const total = apiTokens(e.usage, true);
          usage(total === null ? null : Math.max(0, total - reported));
          const result = claudeResult.safeParse(e);
          complete = result.success && !result.data.is_error;
          reply = complete && result.success ? result.data.result : "";
          break;
        }
      }
    }
    return complete ? reply : "";
  } finally {
    if (!hasUsage || !complete) observer?.usage(null);
    lines.close();
  }
}
