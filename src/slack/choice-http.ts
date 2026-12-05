import ky, { type KyInstance } from "ky";
import { z } from "zod";
import { retryAfterMs } from "./api-limits";

const reaction = z.object({
  name: z.string(), count: z.number().int().nonnegative(), users: z.array(z.string()).default([]),
}).refine(row => row.count >= row.users.length && new Set(row.users).size === row.users.length);
const snapshot = z.object({
  ok: z.literal(true), type: z.literal("message"), channel: z.string(),
  message: z.object({ ts: z.string(), reactions: z.array(reaction)
    .refine(rows => new Set(rows.map(row => row.name)).size === rows.length).default([]) }),
});
const success = z.object({ ok: z.literal(true) });
const failure = z.object({ ok: z.literal(false), error: z.string() });
const transient = new Set(["internal_error", "fatal_error", "request_timeout", "service_unavailable"]);
const knownErrors = new Set(["not_authed", "invalid_auth", "account_inactive", "token_expired", "token_revoked",
  "missing_scope", "not_allowed_token_type", "channel_not_found", "not_in_channel", "no_permission",
  "access_denied", "restricted_action", "is_archived", "invalid_arguments", "message_not_found",
  "too_many_reactions", "invalid_name", "no_reaction"]);

export type SlackReaction = z.infer<typeof reaction>;
type Outcome = { kind: "success"; reactions: SlackReaction[] }
  | { kind: "rate_limited"; retryAfterMs: number } | { kind: "retry" } | { kind: "failed"; reason: string };

export type ChoiceConnection = { readonly botToken: string; readonly signal: AbortSignal; readonly http?: KyInstance };

export async function requestChoiceReaction(connection: ChoiceConnection,
  target: { channel: string; messageTs: string }, emoji?: string): Promise<Outcome> {
  const http = connection.http ?? ky;
  const options = {
    headers: { Authorization: "Bearer " + connection.botToken },
    signal: AbortSignal.any([connection.signal, AbortSignal.timeout(15_000)]),
    timeout: 15_000, retry: 0, redirect: "error" as const, throwHttpErrors: false,
  };
  const item = { channel: target.channel, timestamp: target.messageTs };
  try {
    const response = emoji
      ? await http.post("https://slack.com/api/reactions.add", { ...options, json: { ...item, name: emoji } })
      : await http.get("https://slack.com/api/reactions.get", { ...options, searchParams: { ...item, full: "true" } });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) return { kind: "rate_limited", retryAfterMs: retryAfterMs(response) };
      if (response.status >= 500 || response.status === 408) return { kind: "retry" };
      return { kind: "failed", reason: "http_" + response.status };
    }
    const raw: unknown = await response.json();
    const rejected = failure.safeParse(raw);
    if (rejected.success) {
      const code = rejected.data.error;
      if (code === "ratelimited" || code === "rate_limited") {
        return { kind: "rate_limited", retryAfterMs: retryAfterMs(response) };
      }
      if (emoji && code === "already_reacted") return { kind: "success", reactions: [] };
      if (transient.has(code)) return { kind: "retry" };
      return { kind: "failed", reason: knownErrors.has(code) ? code : "api_error" };
    }
    if (emoji && success.safeParse(raw).success) return { kind: "success", reactions: [] };
    const parsed = snapshot.safeParse(raw);
    if (!emoji && parsed.success && parsed.data.channel === item.channel && parsed.data.message.ts === item.timestamp) {
      return { kind: "success", reactions: parsed.data.message.reactions };
    }
    return { kind: "failed", reason: "invalid_response" };
  } catch (error) {
    return error instanceof SyntaxError ? { kind: "failed", reason: "invalid_response" } : { kind: "retry" };
  }
}
