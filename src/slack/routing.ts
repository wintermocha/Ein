import { extname } from "node:path";
import { z } from "zod";
import { redactCredentials } from "../redaction";

export type Policy = {
  readonly botUser: string;
  readonly ownerUser: string;
  readonly watchChannels: readonly string[];
  readonly blockedUsers: readonly string[];
  readonly otherUserReplyRate: Readonly<Record<string, number>>;
  readonly slackVoice?: { readonly enabled: boolean } | undefined;
};

export type ReactionPolicy = Pick<Policy, "botUser" | "blockedUsers">;
export function isReactionUserAllowed(user: string, policy?: ReactionPolicy): boolean {
  return user !== "USLACKBOT" && user !== policy?.botUser && !policy?.blockedUsers.includes(user);
}

export type RoutingContext = {
  readonly mayBufferReaction?: (channel: string, itemTs: string, user: string, emoji: string) => boolean;
  readonly ownsThread: (channel: string, threadTs: string) => boolean;
  readonly parentOf: (channel: string, ts: string) => string | undefined;
  readonly random: () => number;
};

export type AudioAttachment = {
  readonly id?: string;
  readonly name: string;
  readonly mimetype?: string;
  readonly filetype?: string;
  readonly subtype?: string;
  readonly size?: number;
  readonly durationMs?: number;
  readonly url: string;
};

export type VoicePayload = {
  readonly files: readonly AudioAttachment[];
  readonly caption: string;
};

type Thread = { readonly channel: string; readonly threadTs: string };
type Inbound = RecordFields & {
  readonly line: string;
  readonly bookmarkTs?: string;
  readonly reaction?: { readonly name: string; readonly itemTs: string };
  readonly recoverThread?: false;
  readonly allowReply: boolean;
  readonly voice?: VoicePayload;
};
export type RoutedEvent = {
  readonly track?: Thread & { readonly ts: string };
  readonly inbound?: Inbound;
};

const channelId = z.string().regex(/^[CDG][A-Z0-9]+$/);
const userId = z.string().regex(/^[UW][A-Z0-9]+$/);
const timestamp = z.string().regex(/^\d+\.\d{1,6}$/);
const slackFileSchema = z.object({
  id: z.string().nullish(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  mimetype: z.string().nullish(),
  filetype: z.string().nullish(),
  subtype: z.string().nullish(),
  size: z.number().nonnegative().nullish(),
  duration_ms: z.number().nonnegative().nullish(),
  url_private_download: z.string().nullish(),
  url_private: z.string().nullish(),
  is_external: z.boolean().nullish(),
});
const messageSchema = z.object({
  type: z.enum(["message", "app_mention"]),
  channel: channelId,
  ts: timestamp,
  thread_ts: timestamp.optional(),
  parent_user_id: userId.optional(),
  user: userId.optional(),
  text: z.string().default(""),
  subtype: z.enum(["file_share", "thread_broadcast", "me_message", "bot_message"]).optional(),
  hidden: z.literal(false).optional(),
  bot_id: z.string().optional(),
  app_id: z.string().optional(),
  bot_profile: z.object({ user_id: userId.optional() }).optional(),
  files: z.array(slackFileSchema).optional(),
});
const reactionSchema = z.object({
  type: z.literal("reaction_added"),
  reaction: z.string().regex(/^[A-Za-z0-9_+:.-]+$/),
  event_ts: timestamp,
  item: z.object({ type: z.literal("message"), channel: channelId, ts: timestamp }),
  user: userId,
  item_user: userId.optional(),
});
const eventSchema = z.discriminatedUnion("type", [messageSchema, reactionSchema]);
type Message = z.infer<typeof messageSchema>;
type Reaction = z.infer<typeof reactionSchema>;
type SlackFile = z.infer<typeof slackFileSchema>;

const AUDIO_EXTENSIONS = new Set(["wav", "mp3", "m4a", "ogg", "oga", "opus", "flac", "aac", "mpga"]);
const GENERIC_BINARY_MIMES = new Set(["application/octet-stream", "binary/octet-stream"]);

function isAudioFile(file: SlackFile): boolean {
  if (file.is_external === true) return false;
  if (file.subtype?.toLowerCase() === "slack_audio") return true;
  const mimetype = file.mimetype?.split(";")[0]?.toLowerCase().trim();
  if (mimetype) {
    if (mimetype.startsWith("audio/")) return true;
    if (!GENERIC_BINARY_MIMES.has(mimetype)) return false;
  }
  const filetype = file.filetype?.toLowerCase().trim();
  if (filetype && AUDIO_EXTENSIONS.has(filetype)) return true;
  const ext = file.name ? extname(file.name).toLowerCase().replace(/^\./, "") : "";
  return Boolean(ext && AUDIO_EXTENSIONS.has(ext));
}

function toAudioAttachment(file: SlackFile): AudioAttachment {
  return {
    ...(file.id ? { id: file.id } : {}),
    name: file.title || file.name || "audio",
    ...(file.mimetype ? { mimetype: file.mimetype } : {}),
    ...(file.filetype ? { filetype: file.filetype } : {}),
    ...(file.subtype ? { subtype: file.subtype } : {}),
    ...(file.size !== undefined && file.size !== null ? { size: file.size } : {}),
    ...(file.duration_ms !== undefined && file.duration_ms !== null ? { durationMs: file.duration_ms } : {}),
    url: file.url_private_download ?? file.url_private ?? "",
  };
}

export type RecordFields = Thread & {
  readonly source: "dm" | "dm-thread" | "mention" | "thread-mention" | "own-thread" | "reaction";
  readonly ts: string;
  readonly user: string;
  readonly text: string;
  readonly key: string;
};

export function formatInboundRecord(record: RecordFields, policy: Policy, context: Pick<RoutingContext, "random">): Inbound {
  const { channel, threadTs, ts, user, text, source } = record;
  const redacted = redactCredentials(text);
  const quoted = JSON.stringify(redacted).replace(
    /[\u0085\u2028\u2029]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const rate = policy.otherUserReplyRate[channel];
  const reply = user !== policy.ownerUser && rate !== undefined ? context.random() < rate : undefined;
  const tag = reply === undefined ? "" : reply ? " REPLY=yes" : " REPLY=no";
  const line = `INBOUND ${source} ${channel} ${threadTs} ${ts} ${user} ${quoted}${tag}`;
  return { ...record, text: redacted, line, allowReply: reply !== false };
}

// Mirrors the code `ein setup --pair` issues ("ein-" + 12 random bytes as hex).
const pairingCode = /^ein-[0-9a-f]{24}$/u;

function routeMessage(event: Message, policy: Policy, context: RoutingContext): RoutedEvent {
  const { channel, ts, user } = event;
  const threadTs = event.thread_ts ?? ts;
  if ((user ?? event.bot_profile?.user_id) === policy.botUser) {
    return { track: { channel, threadTs, ts } };
  }
  const botPost = event.bot_id || event.bot_profile || event.app_id || event.subtype === "bot_message";
  if (!user || user === "USLACKBOT" || botPost || policy.blockedUsers.includes(user)) return {};

  const reply = threadTs !== ts;
  const ownRoot = reply && event.parent_user_id === policy.botUser;
  const mention = event.type === "app_mention" ||
    [...event.text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^<>]+)?>/gu)].some((match) => match[1] === policy.botUser);
  let source: RecordFields["source"];
  if (channel.startsWith("D")) {
    source = reply ? "dm-thread" : "dm";
    // Setup already consumed this DM; recovery must not hand it to a receiver as a request.
    if (user === policy.ownerUser && pairingCode.test(event.text.trim())) return {};
  } else if (mention && policy.watchChannels.includes(channel)) {
    source = reply ? "thread-mention" : "mention";
  } else if (reply && (ownRoot || context.ownsThread(channel, threadTs))) {
    source = "own-thread";
  } else {
    return {};
  }
  if (policy.slackVoice?.enabled && event.files?.length) {
    const audioFiles: SlackFile[] = [];
    const otherFiles: SlackFile[] = [];
    for (const file of event.files) {
      if (isAudioFile(file)) audioFiles.push(file);
      else otherFiles.push(file);
    }
    if (audioFiles.length > 0) {
      if (user === policy.ownerUser) {
        const record = { source, channel, threadTs, ts, user, text: event.text.trim(), key: `m:${channel}:${ts}` };
        const inbound = formatInboundRecord(record, policy, context);
        return {
          ...(ownRoot ? { track: { channel, threadTs, ts: threadTs } } : {}),
          inbound: {
            ...inbound,
            voice: { files: audioFiles.map(toAudioAttachment), caption: inbound.text },
          },
        };
      }
      const otherNames = otherFiles.map((file) => file.title || file.name || "file").join(", ");
      if (!event.text.trim() && !otherNames) return {};
      const text = event.text || `[file] ${otherNames}`;
      const record = { source, channel, threadTs, ts, user, text, key: `m:${channel}:${ts}` };
      return {
        ...(ownRoot ? { track: { channel, threadTs, ts: threadTs } } : {}),
        inbound: formatInboundRecord(record, policy, context),
      };
    }
  }
  const fileNames = event.files?.map((file) => file.title || file.name || "file").join(", ");
  const text = event.text || (fileNames ? `[file] ${fileNames}` : "");
  const record = { source, channel, threadTs, ts, user, text, key: `m:${channel}:${ts}` };
  return {
    ...(ownRoot ? { track: { channel, threadTs, ts: threadTs } } : {}),
    inbound: formatInboundRecord(record, policy, context),
  };
}

function routeReaction(event: Reaction, policy: Policy, context: RoutingContext): RoutedEvent {
  const { user, item, item_user, event_ts, reaction } = event;
  if (!isReactionUserAllowed(user, policy)) return {};
  if (item_user !== undefined && item_user !== policy.botUser) return {};
  const parent = context.parentOf(item.channel, item.ts);
  const monitored = item.channel.startsWith("D") || policy.watchChannels.includes(item.channel);
  if (parent === undefined && (item_user !== policy.botUser || !monitored)
    && !context.mayBufferReaction?.(item.channel, item.ts, user, reaction)) return {};
  const record: RecordFields = {
    source: "reaction",
    channel: item.channel,
    threadTs: parent ?? item.ts,
    ts: event_ts,
    user,
    text: `:${reaction}:`,
    key: `r:${item.channel}:${item.ts}:${user}:${reaction}:${event_ts}`,
  };
  const result = formatInboundRecord(record, policy, context);
  return { inbound: { ...result, reaction: { name: reaction, itemTs: item.ts },
    ...(parent === undefined ? { recoverThread: false } : {}),
    ...(reaction === "bookmark" && user === policy.ownerUser ? { bookmarkTs: item.ts } : {}) } };
}

export function route(event: unknown, policy: Policy, context: RoutingContext): RoutedEvent {
  const parsed = eventSchema.safeParse(event);
  if (!parsed.success) return {};
  switch (parsed.data.type) {
    case "message":
    case "app_mention":
      return routeMessage(parsed.data, policy, context);
    case "reaction_added":
      return routeReaction(parsed.data, policy, context);
    default:
      return parsed.data satisfies never;
  }
}
