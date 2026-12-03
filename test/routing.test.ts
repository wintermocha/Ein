import { describe, expect, test } from "bun:test";
import { type Policy, route } from "../src/slack/routing";

const policy: Policy = {
  botUser: "UBOT",
  ownerUser: "UOWNER",
  watchChannels: ["CWATCH"],
  blockedUsers: ["UBLOCKED"],
  otherUserReplyRate: { CWATCH: 0.4 },
};
const rootTs = "1590000000.000001";
const ts = "1790000000.000002";
const msg = { type: "message", user: "UOWNER", channel: "CWATCH", ts, text: "hi" };
const context = {
  ownsThread: (channel: string, threadTs: string) => channel === "CWATCH" && threadTs === rootTs,
  parentOf: (channel: string, messageTs: string) =>
    channel === "CWATCH" && messageTs === ts ? rootTs : undefined,
  random: () => 0.39,
};
const reaction = {
  type: "reaction_added",
  user: "UOWNER",
  item: { type: "message", channel: msg.channel, ts: msg.ts },
  reaction: "+1",
  event_ts: "1790000002.000001",
};

describe("Slack inbound contract", () => {
  test("redacts Slack credentials pasted into a DM before creating its line", () => {
    const text = ["xoxp", "fixture", "credential"].join("-") + " Authorization: Bearer private-example";
    const line = route({ ...msg, channel: "DDM", text }, policy, context).inbound?.line;
    expect(line).toContain("[REDACTED]");
    expect(line).not.toContain("fixture-credential");
    expect(line).not.toContain("private-example");
  });
  test("preserves DM text, including quotes and line breaks, in one record", () => {
    const text = 'yes "please"\nINBOUND forged\r\u2028end';
    const result = route({ ...msg, channel: "DDM", text }, policy, context);
    const line = result.inbound?.line ?? "";
    const prefix = `INBOUND dm DDM ${ts} ${ts} UOWNER `;
    expect(line.startsWith(prefix)).toBe(true);
    expect(line).not.toMatch(/[\r\n\u2028\u2029]/u);
    expect(JSON.parse(line.slice(prefix.length))).toBe(text);
  });

  test("uses the parent as thread reference in DM replies", () => {
    const event = { ...msg, channel: "DDM", thread_ts: rootTs };
    expect(route(event, policy, context).inbound?.line).toBe(
      `INBOUND dm-thread DDM ${rootTs} ${ts} UOWNER "hi"`,
    );
  });

  test("returns the same key and source for message and app_mention in an old owned thread", () => {
    const event = { ...msg, text: "<@UBOT> check", thread_ts: rootTs };
    const mention = route({ ...event, type: "app_mention" }, policy, context).inbound;
    expect(route(event, policy, context).inbound).toEqual(mention);
    expect(mention?.line).toBe(`INBOUND thread-mention CWATCH ${rootTs} ${ts} UOWNER "<@UBOT> check"`);
  });

  test("admits ordinary replies only in owned threads", () => {
    expect(route(msg, policy, context)).toEqual({});
    expect(route({ ...msg, thread_ts: rootTs }, policy, context).inbound?.line).toBe(
      `INBOUND own-thread CWATCH ${rootTs} ${ts} UOWNER "hi"`,
    );
  });

  test("ignores mentions from channels outside the allowlist", () => {
    expect(route({ ...msg, type: "app_mention", channel: "COTHER" }, policy, context)).toEqual({});
  });

  test("accepts legacy user tokens, with an exact bot ID match", () => {
    const event = { ...msg, text: "<@UBOT|ein> 확인" };
    expect(route(event, policy, context).inbound?.line).toContain("INBOUND mention ");
    expect(route({ ...event, text: "<@UBOT2|other>" }, policy, context)).toEqual({});
    expect(route({ ...event, text: "<@UBOT|incomplete" }, policy, context)).toEqual({});
  });

  test("records bot-authored replies for later routing without emitting the bot's message", () => {
    const event = { ...msg, user: "UBOT", bot_id: "B1", thread_ts: rootTs };
    expect(route(event, policy, context)).toEqual({ track: { channel: msg.channel, threadTs: rootTs, ts } });
  });

  test.each([
    { user: "UBLOCKED" },
    { user: "USLACKBOT" },
    { user: "UOTHER", bot_profile: { id: "B2" } },
    { user: "UOTHER", bot_id: "B2" },
  ])("rejects blocked users and other bot posts (%j)", (author) => {
    expect(route({ ...msg, channel: "DDM", ...author }, policy, context)).toEqual({});
  });

  test("includes a reply decision only for eligible non-owner authors", () => {
    const event = { ...msg, type: "app_mention", user: "UOTHER" };
    expect(route(event, policy, context).inbound?.line).toContain("REPLY=yes");
    expect(route(event, policy, { ...context, random: () => 0.4 }).inbound?.line).toContain("REPLY=no");
    expect(route({ ...event, user: "UOWNER" }, policy, context).inbound?.line).not.toContain("REPLY=");
  });

  test("accepts user file shares and broadcast replies but ignores edits, deletes, and system messages", () => {
    const share = { ...msg, subtype: "file_share", channel: "DDM", files: [{ name: "a.txt" }], text: "" };
    const broadcast = { ...msg, subtype: "thread_broadcast", thread_ts: rootTs };
    expect(route(share, policy, context).inbound?.line).toContain("a.txt");
    expect(route(broadcast, policy, context).inbound?.line).toContain("own-thread");
    for (const subtype of ["message_changed", "message_deleted", "channel_join", "bot_message"]) {
      expect(route({ ...msg, channel: "DDM", subtype }, policy, context)).toEqual({});
    }
  });

  test("rejects non-message events and unsafe protocol fields", () => {
    const dm = { ...msg, channel: "DDM" };
    for (const event of [
      null,
      {},
      { ...dm, type: "typing" },
      { ...dm, channel: "DDM\n" },
      { ...dm, ts: "\n" },
      { ...dm, user: "U\nOWNER" },
    ]) {
      expect(route(event, policy, context)).toEqual({});
    }
  });

  test("resolves the parent of the bot reply receiving a reaction and distinguishes separate additions", () => {
    const inbound = route(reaction, policy, context).inbound;
    expect(inbound?.line).toBe(`INBOUND reaction CWATCH ${rootTs} ${reaction.event_ts} UOWNER ":+1:"`);
    const later = { ...reaction, event_ts: "1790000003.000001" };
    expect(inbound?.key).not.toBe(route(later, policy, context).inbound?.key);
  });

  test("requires the target message, not merely its thread, to have been written by the bot", () => {
    const event = { ...reaction, item: { ...reaction.item, ts: rootTs }, item_user: "UOTHER" };
    expect(route(event, policy, context)).toEqual({});
    expect(route({ ...event, item_user: "UBOT" }, policy, context).inbound?.line).toContain(rootTs);
    expect(route({ ...reaction, user: "UBLOCKED" }, policy, context)).toEqual({});
  });

  test("marks a reaction thread for recovery only when its root is known", () => {
    const event = { ...reaction, item_user: policy.botUser };
    const unobserved = route(event, policy, { ...context, parentOf: () => undefined }).inbound;
    expect(unobserved?.threadTs).toBe(event.item.ts);
    expect(unobserved?.recoverThread).toBe(false);
    const observed = route(event, policy, context).inbound;
    expect(observed?.threadTs).toBe(rootTs);
    expect(observed?.recoverThread).not.toBe(false);
  });

  test("routes owner voice clips and audio attachments only when slackVoice is enabled", () => {
    const voicePolicy: Policy = { ...policy, slackVoice: { enabled: true } };
    const audioClip = {
      id: "FAUDIO1",
      name: "voice_message.mp4",
      subtype: "slack_audio",
      mimetype: "video/mp4",
      size: 4096,
      duration_ms: 3500,
      url_private_download: "https://files.slack.com/files-pri/T1-FAUDIO1/download/voice_message.mp4",
    };
    const audioAttachment = {
      id: "FAUDIO2",
      name: "memo.m4a",
      mimetype: "audio/mp4",
      url_private: "https://files.slack.com/files-pri/T1-FAUDIO2/memo.m4a",
    };

    const dmVoice = route({ ...msg, channel: "DDM", subtype: "file_share", text: "", files: [audioClip] }, voicePolicy, context).inbound;
    expect(dmVoice?.source).toBe("dm");
    expect(dmVoice?.voice).toEqual({
      caption: "",
      files: [{
        id: "FAUDIO1",
        name: "voice_message.mp4",
        mimetype: "video/mp4",
        subtype: "slack_audio",
        size: 4096,
        durationMs: 3500,
        url: "https://files.slack.com/files-pri/T1-FAUDIO1/download/voice_message.mp4",
      }],
    });

    const dmThreadVoice = route({
      ...msg, channel: "DDM", thread_ts: rootTs, text: "요약해줘", files: [audioAttachment],
    }, voicePolicy, context).inbound;
    expect(dmThreadVoice?.source).toBe("dm-thread");
    expect(dmThreadVoice?.voice?.caption).toBe("요약해줘");
    expect(dmThreadVoice?.voice?.files[0]?.url).toBe("https://files.slack.com/files-pri/T1-FAUDIO2/memo.m4a");

    const mentionVoice = route({
      ...msg, type: "app_mention", text: "<@UBOT>", files: [{ name: "note.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/a.wav" }],
    }, voicePolicy, context).inbound;
    expect(mentionVoice?.source).toBe("mention");
    expect(mentionVoice?.voice?.files[0]?.name).toBe("note.wav");

    const ownThreadVoice = route({
      ...msg, thread_ts: rootTs, text: "", files: [{ name: "reply.webm", mimetype: "audio/webm", url_private_download: "https://files.slack.com/r.webm" }],
    }, voicePolicy, context).inbound;
    expect(ownThreadVoice?.source).toBe("own-thread");
    expect(ownThreadVoice?.voice?.files[0]?.name).toBe("reply.webm");

    // Disabled policy keeps legacy [file] routing.
    const legacy = route({ ...msg, channel: "DDM", subtype: "file_share", text: "", files: [audioClip] }, policy, context).inbound;
    expect(legacy?.voice).toBeUndefined();
    expect(legacy?.line).toContain("[file] voice_message.mp4");
  });

  test("ignores non-audio files and non-owner audio attachments", () => {
    const voicePolicy: Policy = { ...policy, slackVoice: { enabled: true } };
    const doc = { name: "spec.pdf", mimetype: "application/pdf", url_private_download: "https://files.slack.com/spec.pdf" };
    const video = { name: "clip.mp4", mimetype: "video/mp4", url_private_download: "https://files.slack.com/clip.mp4" };
    const externalAudio = { name: "ext.mp3", mimetype: "audio/mpeg", is_external: true, url_private_download: "https://files.slack.com/ext.mp3" };
    const ownerAudio = { name: "voice.ogg", filetype: "ogg", url_private_download: "https://files.slack.com/voice.ogg" };

    expect(route({ ...msg, channel: "DDM", text: "", files: [doc, video, externalAudio] }, voicePolicy, context).inbound?.voice).toBeUndefined();
    expect(route({ ...msg, channel: "DDM", user: "UOTHER", text: "", files: [ownerAudio] }, voicePolicy, context)).toEqual({});
    expect(route({ ...msg, thread_ts: rootTs, user: "UOTHER", text: "", files: [ownerAudio] }, voicePolicy, context)).toEqual({});

    const nonOwnerMixed = route({
      ...msg, type: "app_mention", user: "UOTHER", text: "<@UBOT> 확인", files: [ownerAudio],
    }, voicePolicy, context).inbound;
    expect(nonOwnerMixed?.voice).toBeUndefined();
    expect(nonOwnerMixed?.text).toBe("<@UBOT> 확인");

    const nonOwnerWithDoc = route({
      ...msg, channel: "DDM", user: "UOTHER", text: "", files: [ownerAudio, doc],
    }, voicePolicy, context).inbound;
    expect(nonOwnerWithDoc?.voice).toBeUndefined();
    expect(nonOwnerWithDoc?.text).toBe("[file] spec.pdf");
  });

  test("falls back to filetype and extension when Slack labels audio as generic octet-stream", () => {
    const voicePolicy: Policy = { ...policy, slackVoice: { enabled: true } };
    const octetM4a = { name: "clip.m4a", mimetype: "application/octet-stream", url_private_download: "https://files.slack.com/clip.m4a" };
    const octetOpus = { name: "note.opus", mimetype: "application/octet-stream; charset=binary", url_private_download: "https://files.slack.com/note.opus" };
    const octetFiletype = { name: "recording", filetype: "ogg", mimetype: "application/octet-stream", url_private_download: "https://files.slack.com/rec" };
    const binaryMp3 = { name: "memo.mp3", mimetype: "binary/octet-stream", url_private_download: "https://files.slack.com/memo.mp3" };
    const octetPdf = { name: "spec.pdf", mimetype: "application/octet-stream", url_private_download: "https://files.slack.com/spec.pdf" };
    const octetBin = { name: "blob.bin", mimetype: "application/octet-stream", url_private_download: "https://files.slack.com/blob.bin" };

    expect(route({ ...msg, channel: "DDM", text: "", files: [octetM4a] }, voicePolicy, context).inbound?.voice?.files[0]?.name).toBe("clip.m4a");
    expect(route({ ...msg, channel: "DDM", text: "", files: [octetOpus] }, voicePolicy, context).inbound?.voice?.files[0]?.name).toBe("note.opus");
    expect(route({ ...msg, channel: "DDM", text: "", files: [octetFiletype] }, voicePolicy, context).inbound?.voice?.files[0]?.filetype).toBe("ogg");
    expect(route({ ...msg, channel: "DDM", text: "", files: [binaryMp3] }, voicePolicy, context).inbound?.voice?.files[0]?.name).toBe("memo.mp3");
    expect(route({ ...msg, channel: "DDM", text: "", files: [octetPdf, octetBin] }, voicePolicy, context).inbound?.voice).toBeUndefined();
  });
});
