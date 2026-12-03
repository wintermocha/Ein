import { EventEmitter } from "node:events";
import ky, { type KyInstance } from "ky";
import { z } from "zod";
import { redactCredentials } from "../redaction";
import type {
  PostOutcome,
  ProgressAction,
  ProgressStore,
  ReactionOutcome,
  ReconcileOutcome,
  UpdateOutcome,
} from "./progress-store";

export type ProgressOptions = {
  readonly store: ProgressStore;
  readonly scope: string;
  readonly botToken: string;
  readonly botUser: string;
  readonly signal: AbortSignal;
  readonly http?: KyInstance;
  readonly now?: () => number;
  readonly elapsedIntervalMs?: number;
  readonly onIssue?: (reason: string) => void;
};

export type ProgressHandle = {
  readonly wake: () => void;
  readonly stop: () => Promise<void>;
};

const endpoint = "https://slack.com/api/";
const timestamp = z.string().regex(/^\d{1,12}\.\d{6}$/);
const apiFailure = z.object({ ok: z.literal(false), error: z.string() });
const apiSuccess = z.object({ ok: z.literal(true) });
const postReceipt = z.object({ ok: z.literal(true), channel: z.string(), ts: timestamp });
const statusMetadata = z.object({
  event_type: z.literal("ein_status"),
  event_payload: z.object({ status_id: z.string() }),
});
const slackPage = z.object({
  ok: z.literal(true),
  messages: z.array(z.object({
    ts: timestamp,
    user: z.string().optional(),
    bot_profile: z.object({ user_id: z.string().optional() }).optional(),
    thread_ts: z.string().optional(),
    text: z.string().optional(),
    metadata: z.unknown().optional(),
  })),
  has_more: z.boolean().optional(),
  is_limited: z.boolean().optional(),
  response_metadata: z.object({ next_cursor: z.string().nullish() }).optional(),
});

const authAndTargetErrors = new Set([
  "not_authed", "invalid_auth", "account_inactive", "token_expired", "token_revoked",
  "missing_scope", "not_allowed_token_type", "channel_not_found", "not_in_channel",
  "no_permission", "access_denied", "restricted_action", "is_archived", "invalid_arguments",
]);
const reactionPermanentErrors = new Set([
  ...authAndTargetErrors, "message_not_found", "too_many_reactions", "invalid_name", "no_reaction",
]);
const postPermanentErrors = new Set([
  ...authAndTargetErrors, "thread_not_found", "invalid_metadata", "msg_too_long", "no_text",
]);
const updatePermanentErrors = new Set([
  ...authAndTargetErrors, "message_not_found", "cant_update_message", "edit_window_closed", "msg_too_long", "no_text",
]);

function connection(options: Pick<ProgressOptions, "botToken" | "signal">) {
  return {
    headers: { Authorization: `Bearer ${options.botToken}` },
    retry: 0,
    timeout: 15_000,
    throwHttpErrors: false,
    redirect: "error" as const,
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]),
  };
}

function parseRetryAfterMs(response: Response): number {
  const raw = response.headers.get("retry-after");
  const seconds = raw !== null && /^\d+$/.test(raw) ? Number(raw) : 60;
  return Math.min(3_600, Math.max(1, seconds)) * 1_000;
}

function isRateLimitCode(code: string): boolean {
  return code === "ratelimited" || code === "rate_limited";
}

async function addReaction(
  options: ProgressOptions,
  action: Extract<ProgressAction, { kind: "react" }>,
): Promise<ReactionOutcome> {
  const http = options.http ?? ky;
  try {
    const response = await http.post(endpoint + "reactions.add", {
      ...connection(options),
      json: { channel: action.channel, name: "eyes", timestamp: action.messageTs },
    });
    if (response.status === 429) {
      await response.body?.cancel();
      return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [400, 401, 403, 404, 405].includes(response.status) ? { kind: "failed" } : { kind: "retry" };
    }
    const raw: unknown = await response.json();
    if (apiSuccess.safeParse(raw).success) return { kind: "done" };
    const failure = apiFailure.safeParse(raw);
    if (!failure.success) return { kind: "retry" };
    const code = failure.data.error;
    if (code === "already_reacted") return { kind: "done" };
    if (isRateLimitCode(code)) return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
    if (reactionPermanentErrors.has(code)) return { kind: "failed" };
  } catch {
    // Transient network errors never abort the receiver or main work.
  }
  return { kind: "retry" };
}

async function postStatus(
  options: ProgressOptions,
  action: Extract<ProgressAction, { kind: "post" }>,
): Promise<PostOutcome> {
  const http = options.http ?? ky;
  const text = redactCredentials(action.text);
  try {
    const response = await http.post(endpoint + "chat.postMessage", {
      ...connection(options),
      json: {
        channel: action.channel,
        text,
        ...(action.threadTs ? { thread_ts: action.threadTs } : {}),
        metadata: {
          event_type: "ein_status",
          event_payload: { status_id: action.marker },
        },
      },
    });
    if (response.status === 429) {
      await response.body?.cancel();
      return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [400, 401, 403, 404, 405].includes(response.status) ? { kind: "failed" } : { kind: "uncertain" };
    }
    const raw: unknown = await response.json();
    const failure = apiFailure.safeParse(raw);
    if (failure.success) {
      const code = failure.data.error;
      if (isRateLimitCode(code)) return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
      if (postPermanentErrors.has(code)) return { kind: "failed" };
      return { kind: "uncertain" };
    }
    const receipt = postReceipt.safeParse(raw);
    if (receipt.success && receipt.data.channel === action.channel) {
      return { kind: "posted", ts: receipt.data.ts, text };
    }
  } catch {
    // Slack may have accepted the status post before the connection dropped.
  }
  return { kind: "uncertain" };
}

async function reconcileStatus(
  options: ProgressOptions,
  action: Extract<ProgressAction, { kind: "reconcile" }>,
): Promise<ReconcileOutcome> {
  const http = options.http ?? ky;
  const method = action.threadTs ? "conversations.replies" : "conversations.history";
  const query = new URLSearchParams({
    channel: action.channel,
    include_all_metadata: "true",
    limit: "100",
    oldest: (Math.max(0, action.startedAt - 60_000) / 1_000).toFixed(6),
    inclusive: "true",
  });
  if (action.threadTs) query.set("ts", action.threadTs);
  const visited = new Set<string>();
  let cursor: string | undefined;
  try {
    while (!options.signal.aborted) {
      if (cursor) {
        query.set("cursor", cursor);
        visited.add(cursor);
      }
      const response = await http.get(endpoint + method, { ...connection(options), searchParams: query });
      if (response.status === 429) {
        await response.body?.cancel();
        return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return [400, 401, 403, 404, 405].includes(response.status) ? { kind: "failed" } : { kind: "retry" };
      }
      const raw: unknown = await response.json();
      const failure = apiFailure.safeParse(raw);
      if (failure.success) {
        const code = failure.data.error;
        if (isRateLimitCode(code)) return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
        if (authAndTargetErrors.has(code) || code === "thread_not_found" || code === "invalid_cursor") {
          return { kind: "failed" };
        }
        return { kind: "retry" };
      }
      const parsed = slackPage.safeParse(raw);
      if (!parsed.success) return { kind: "failed" };
      const page = parsed.data;
      for (const message of page.messages) {
        const parent = message.thread_ts === message.ts ? null : message.thread_ts ?? null;
        const author = message.user ?? message.bot_profile?.user_id;
        if (author !== options.botUser || parent !== action.threadTs) continue;
        const meta = statusMetadata.safeParse(message.metadata);
        if (meta.success && meta.data.event_payload.status_id === action.marker) {
          return { kind: "found", ts: message.ts, text: message.text ?? "" };
        }
      }
      const next = page.response_metadata?.next_cursor;
      if (page.is_limited || (!next && page.has_more) || (next && visited.has(next))) {
        return { kind: "failed" };
      }
      if (!next) return { kind: "absent" };
      if (visited.size >= 3) return { kind: "retry" };
      cursor = next;
    }
  } catch {
    // Retry reading on transient network errors.
  }
  return { kind: "retry" };
}

async function updateStatus(
  options: ProgressOptions,
  action: Extract<ProgressAction, { kind: "update" }>,
): Promise<UpdateOutcome> {
  const http = options.http ?? ky;
  const text = redactCredentials(action.text);
  try {
    const response = await http.post(endpoint + "chat.update", {
      ...connection(options),
      json: { channel: action.channel, ts: action.statusTs, text },
    });
    if (response.status === 429) {
      await response.body?.cancel();
      return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [400, 401, 403, 404, 405].includes(response.status) ? { kind: "failed" } : { kind: "retry" };
    }
    const raw: unknown = await response.json();
    if (apiSuccess.safeParse(raw).success) return { kind: "updated", text };
    const failure = apiFailure.safeParse(raw);
    if (!failure.success) return { kind: "retry" };
    const code = failure.data.error;
    if (isRateLimitCode(code)) return { kind: "rate_limited", retryAfterMs: parseRetryAfterMs(response) };
    if (updatePermanentErrors.has(code)) return { kind: "failed" };
  } catch {
    // Transient network errors never abort the receiver or main work.
  }
  return { kind: "retry" };
}

/** Execute at most one due Slack progress step (reaction, status post, reconcile, or in-place update). */
export async function stepProgress(options: ProgressOptions): Promise<boolean> {
  if (options.signal.aborted) return false;
  const now = options.now ?? Date.now;
  const elapsedIntervalMs = options.elapsedIntervalMs ?? 60_000;
  let action: ProgressAction | null = null;
  try {
    action = options.store.claimNext(options.scope, now(), elapsedIntervalMs);
  } catch {
    options.onIssue?.("progress store read failed");
    return false;
  }
  if (!action) return false;
  try {
    switch (action.kind) {
      case "react": {
        const outcome = await addReaction(options, action);
        if (options.signal.aborted && outcome.kind === "retry") return false;
        options.store.settleReaction(action.key, outcome, now());
        if (outcome.kind === "failed") options.onIssue?.("progress reaction failed");
        return true;
      }
      case "reconcile": {
        const outcome = await reconcileStatus(options, action);
        if (options.signal.aborted && outcome.kind === "retry") return false;
        options.store.settleReconcile(action.key, outcome, now());
        if (outcome.kind === "failed") options.onIssue?.("progress reconcile failed");
        return true;
      }
      case "post": {
        const outcome = await postStatus(options, action);
        options.store.settlePost(action.key, outcome, now());
        if (outcome.kind === "failed") options.onIssue?.("progress status post failed");
        return true;
      }
      case "update": {
        const outcome = await updateStatus(options, action);
        if (options.signal.aborted && outcome.kind === "retry") return false;
        options.store.settleUpdate(action.key, outcome, now());
        if (outcome.kind === "failed") options.onIssue?.("progress status update failed");
        return true;
      }
      default:
        return action satisfies never;
    }
  } catch {
    options.onIssue?.("progress update step failed");
    return false;
  }
}

function waitForWake(events: EventEmitter, waitMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      events.off("change", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(1, waitMs));
    events.once("change", done);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Run an isolated background loop that reacts to incoming requests and keeps status messages updated in place. */
export function startProgress(options: ProgressOptions): ProgressHandle {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const events = new EventEmitter();
  const now = options.now ?? Date.now;
  const elapsedIntervalMs = options.elapsedIntervalMs ?? 60_000;
  const wake = () => {
    if (!signal.aborted) events.emit("change");
  };
  const loop = (async () => {
    while (!signal.aborted) {
      const worked = await stepProgress({ ...options, signal });
      if (worked || signal.aborted) continue;
      let waitMs = 30_000;
      try {
        const current = now();
        const wakeAt = options.store.nextWakeAt(options.scope, current, elapsedIntervalMs);
        if (wakeAt !== null) {
          waitMs = Math.min(30_000, Math.max(1, wakeAt - current));
        }
      } catch {
        waitMs = 30_000;
      }
      await waitForWake(events, waitMs, signal);
    }
  })().catch(() => {
    options.onIssue?.("progress loop stopped unexpectedly");
  });
  return {
    wake,
    async stop() {
      controller.abort();
      await loop;
    },
  };
}
