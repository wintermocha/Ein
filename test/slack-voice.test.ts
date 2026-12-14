import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import type { Config } from "../src/config";
import { deliverNext } from "../src/slack/sender";
import { processSlackVoice } from "../src/slack/voice-worker";
import { ReceiverState } from "../src/state";

function makePcm16kMonoWav(seconds: number): Buffer {
  const sampleRate = 16_000;
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const dataBytes = Math.round(seconds * byteRate);
  const alignedDataBytes = dataBytes - (dataBytes % 2);
  const buffer = Buffer.alloc(44 + alignedDataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + alignedDataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(alignedDataBytes, 40);
  return buffer;
}

const baseConfig: Config = {
  team: "TTEAM",
  appId: "AEIN",
  botUser: "UBOT",
  ownerUser: "UOWNER",
  watchChannels: ["CWATCH"],
  blockedUsers: [],
  otherUserReplyRate: {},
  stateFile: ":memory:",
  projects: {},
  slackVoice: {
    enabled: true,
    maxBytes: 1_000_000,
    maxSeconds: 10,
    timeoutMs: 5_000,
  },
};

let dir: string;
let tempRoot: string;
let states: ReceiverState[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ein-slack-voice-test-"));
  tempRoot = join(dir, "tmp");
  writeFileSync(join(dir, ".keep"), "");
  rmSync(join(dir, ".keep"));
  Bun.spawnSync(["mkdir", "-p", tempRoot]);
  states = [];
});

afterEach(() => {
  for (const state of states) state.close();
  rmSync(dir, { recursive: true, force: true });
});

function openState(mode: "listen" | "orchestrate" | { readonly session: string } = "orchestrate", dbPath = ":memory:") {
  const state = new ReceiverState(dbPath, baseConfig.team, baseConfig.botUser, mode);
  states.push(state);
  return state;
}

const scopedVoice = {
  type: "message",
  channel: "DDM",
  user: baseConfig.ownerUser,
  ts: "1730000061.000001",
  text: "",
  files: [{ name: "scoped.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/scoped.wav" }],
};

function attachedSession(cwd: string) {
  return { session: JSON.stringify([baseConfig.ownerUser, cwd, "pane-1"]) };
}

describe("Slack voice conversation order (#111)", () => {
  const modes = ["listen", "orchestrate", "attached"] as const;
  const root = "1730000080.000001";
  const firstVoice = { ...scopedVoice, thread_ts: root, ts: "1730000080.000002" };
  const followUp = {
    type: "message", channel: firstVoice.channel, thread_ts: root, ts: "1730000080.000003",
    user: baseConfig.ownerUser, text: "범위 수정",
  };
  const unrelated = { ...followUp, thread_ts: "1730000081.000001", ts: "1730000081.000002", text: "다른 스레드" };

  function takeReady(state: ReceiverState, mode: typeof modes[number]): string[] {
    const texts: string[] = [];
    if (mode === "listen") {
      state.drain(line => texts.push(line.slice(line.indexOf('"') + 1, line.lastIndexOf('"'))));
    } else if (mode === "orchestrate") {
      for (let job = state.jobs.ready()[0]; job; job = state.jobs.ready()[0]) {
        texts.push(job.text);
        state.jobs.answer(job.id, job.attempt, "확인");
      }
    } else {
      const inbox = state.inbox;
      if (!inbox) throw new Error("연결된 수신함이 없습니다.");
      for (let message = inbox.claim(false); message; message = inbox.claim(false)) {
        texts.push(message.text);
        inbox.reply(message.receipt, "확인");
      }
    }
    return texts;
  }

  for (const mode of modes) {
    test.each(["success", "failure"] as const)(`${mode}: orders text behind pending voice across restart (%s)`, async outcome => {
      const scope = mode === "attached" ? attachedSession(dir) : mode;
      const path = join(dir, "order.sqlite");
      const initial = openState(scope, path);
      initial.consume(firstVoice, baseConfig);
      initial.consume(followUp, baseConfig);
      initial.close();

      const state = openState(scope, path);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const voiceConfig = join(dir, "voice.json");
      writeFileSync(voiceConfig, "{}");
      const config = { ...baseConfig, slackVoice: { ...baseConfig.slackVoice, enabled: true, voiceConfig } };
      // The WAV and transcriber are local fixtures; the handshake controls when the request resolves.
      const work = processSlackVoice(state, config, {
        botToken: "xoxb-fixture",
        signal: AbortSignal.timeout(3000),
        tempRoot,
        fetch: Object.assign(async () => new Response(new Uint8Array(makePcm16kMonoWav(0.01))), {
          preconnect: () => {},
        }),
        transcribe: async () => {
          started.resolve();
          await release.promise;
          return outcome === "success" ? "첫 음성 요청" : "";
        },
      });
      try {
        await Promise.race([started.promise, work.then(() => { throw new Error("전사가 시작되지 않았습니다."); })]);
        // Replayed events must not add a second request, and other threads can still run.
        state.consume(followUp, config);
        state.consume(unrelated, config);
        expect(takeReady(state, mode)).toEqual(["다른 스레드"]);
      } finally {
        release.resolve();
        await work;
      }
      expect(takeReady(state, mode)).toEqual(outcome === "success" ? ["첫 음성 요청", "범위 수정"] : ["범위 수정"]);
    });
  }

  test("orders a later top-level DM behind a pending top-level DM voice but not another DM thread", () => {
    const state = openState("orchestrate");
    const topLevelVoice = { ...scopedVoice, ts: "1730000082.000001" };
    const later = { type: "message", channel: topLevelVoice.channel, ts: "1730000082.000002", user: baseConfig.ownerUser, text: "추가 요청" };
    state.consume(topLevelVoice, baseConfig);
    state.consume(later, baseConfig);
    state.consume(unrelated, baseConfig);
    expect(takeReady(state, "orchestrate")).toEqual(["다른 스레드"]);
    const pending = state.nextVoice(baseConfig.ownerUser);
    if (!pending) throw new Error("최상위 DM 음성 요청이 없습니다.");
    expect(state.completeVoice(pending.id, "첫 음성 요청", baseConfig)).toBe(true);
    expect(takeReady(state, "orchestrate")).toEqual(["첫 음성 요청", "추가 요청"]);
  });

  test("releases held text without a notice when voice is off after a restart", async () => {
    const path = join(dir, "disabled.sqlite");
    const initial = openState("orchestrate", path);
    initial.consume(firstVoice, baseConfig);
    initial.consume(followUp, baseConfig);
    expect(takeReady(initial, "orchestrate")).toEqual([]);
    initial.close();

    const state = openState("orchestrate", path);
    const disabled: Config = { ...baseConfig, slackVoice: { enabled: false } };
    await processSlackVoice(state, disabled, {
      botToken: "xoxb-fixture",
      signal: AbortSignal.timeout(3000),
      tempRoot,
      fetch: (async () => { throw new Error("음성을 내려받지 않아야 합니다."); }) as unknown as typeof globalThis.fetch,
      transcribe: async () => { throw new Error("전사하지 않아야 합니다."); },
    });
    expect(state.nextVoice()).toBeUndefined();
    expect(takeReady(state, "orchestrate")).toEqual(["범위 수정"]);
    expect(state.voiceNotices.claimDelivery(Date.now())).toBeNull();
  });

  test.each(["download deadline", "caller cancellation"] as const)(
    "settles a rate-limited voice request according to %s (#297)",
    async outcome => {
      const dbPath = join(dir, "rate-limit.sqlite");
      const state = openState("orchestrate", dbPath);
      const voiceConfig = join(dir, "voice.json");
      writeFileSync(voiceConfig, "{}");
      const deadline = outcome === "download deadline";
      const config: Config = {
        ...baseConfig, slackVoice: { enabled: true, voiceConfig, timeoutMs: deadline ? 50 : 5_000 },
      };
      state.consume(firstVoice, config);
      state.consume(followUp, config);
      expect(state.jobs.ready()).toEqual([]);

      const receiver = AbortSignal.timeout(3_000);
      const caller = new AbortController();
      let requests = 0;
      let delivered = 0;
      const voice = () => new Response(new Uint8Array(makePcm16kMonoWav(0.01)));
      const deps = {
        botToken: "xoxb-fixture",
        tempRoot,
        fetch: Object.assign(async () => {
          if (++requests !== 1) return voice();
          const body = new ReadableStream({
            cancel() {
              if (!deadline) {
                AbortSignal.timeout(25).addEventListener("abort", () => caller.abort(), { once: true });
              }
            },
          });
          return new Response(body, { status: 429, headers: { "retry-after": "2" } });
        }, { preconnect: globalThis.fetch.preconnect }),
        transcribe: async () => "음성 요청",
        onDelivered: () => { delivered++; },
      };
      await processSlackVoice(state, config, { ...deps, signal: AbortSignal.any([receiver, caller.signal]) });
      expect(receiver.aborted).toBe(false);
      expect(requests).toBe(1);
      expect(readdirSync(tempRoot)).toEqual([]);

      state.close();
      const reopened = openState("orchestrate", dbPath);
      if (deadline) {
        expect(delivered).toBe(1);
        expect(reopened.nextVoice()).toBeUndefined();
        expect(reopened.voiceNotices.claimDelivery(Date.now())).toMatchObject({
          channel: firstVoice.channel,
          threadTs: root,
          text: "음성 전사에 실패했습니다: Slack 오디오 다운로드 시간이 초과되었습니다.",
        });
        expect(takeReady(reopened, "orchestrate")).toEqual([followUp.text]);
      } else {
        expect(caller.signal.aborted).toBe(true);
        expect(delivered).toBe(0);
        expect(reopened.nextVoice()?.ts).toBe(firstVoice.ts);
        expect(reopened.voiceNotices.claimDelivery(Date.now())).toBeNull();
        expect(reopened.jobs.ready()).toEqual([]);

        await processSlackVoice(reopened, config, {
          ...deps,
          signal: AbortSignal.timeout(3_000),
          fetch: Object.assign(async () => voice(), { preconnect: globalThis.fetch.preconnect }),
        });
        expect(reopened.nextVoice()).toBeUndefined();
        expect(takeReady(reopened, "orchestrate")).toEqual(["음성 요청", followUp.text]);
      }
    },
  );
});

describe("Slack voice transcription worker", () => {
  test("ignores non-owner audio uploads and disabled slackVoice without downloading or transcribing", async () => {
    const state = openState("orchestrate");
    let fetches = 0;
    let transcribes = 0;
    const fetchMock = (async () => {
      fetches++;
      return new Response(new Uint8Array(makePcm16kMonoWav(0.5)), { status: 200, headers: { "content-type": "audio/wav" } });
    }) as unknown as typeof globalThis.fetch;

    state.consume({
      type: "message",
      channel: "DDM",
      user: "UOTHER",
      ts: "1730000001.000001",
      text: "",
      files: [{ name: "other.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/other.wav" }],
    }, baseConfig);

    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-secret-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => {
        transcribes++;
        return "should not run";
      },
    });
    expect(fetches).toBe(0);
    expect(transcribes).toBe(0);
    expect(state.jobs.ready()).toEqual([]);
    expect(state.jobs.claimDelivery(Date.now())).toBeNull();

    // Disabled config leaves owner audio out of the voice queue.
    const disabledConfig: Config = { ...baseConfig, slackVoice: { enabled: false } };
    state.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000002.000001",
      text: "",
      files: [{ name: "owner.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/owner.wav" }],
    }, disabledConfig);
    await processSlackVoice(state, disabledConfig, {
      botToken: "xoxb-secret-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => {
        transcribes++;
        return "should not run";
      },
    });
    expect(fetches).toBe(0);
    expect(transcribes).toBe(0);
    expect(state.jobs.ready().map(j => j.text)).toEqual(["[file] owner.wav"]);
  });

  test("downloads with bot token, transcribes once per event, delivers across modes, and cleans temp files", async () => {
    const wav = makePcm16kMonoWav(1);
    const authHeaders: Array<string | null> = [];
    let transcribeCalls = 0;
    const fetchMock = (async (_url: string | URL | Request, init?: RequestInit) => {
      authHeaders.push(new Headers(init?.headers).get("authorization"));
      return new Response(new Uint8Array(wav), { status: 200, headers: { "content-type": "audio/wav" } });
    }) as unknown as typeof globalThis.fetch;

    // 1. Orchestrate mode (including duplicate Slack event and credential redaction).
    const orchestrate = openState("orchestrate");
    const event = {
      type: "app_mention",
      channel: "CWATCH",
      user: "UOWNER",
      ts: "1730000010.000001",
      text: "<@UBOT> 배포 확인",
      files: [{
        name: "clip.wav",
        subtype: "slack_audio",
        mimetype: "audio/wav",
        url_private_download: "https://files.slack.com/files-pri/T1/clip.wav",
      }],
    };
    orchestrate.consume(event, baseConfig);
    orchestrate.consume(event, baseConfig);
    let deliveredCount = 0;
    await processSlackVoice(orchestrate, baseConfig, {
      botToken: "xoxb-owner-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => {
        transcribeCalls++;
        return "토큰 xoxb-leaked-in-speech 빼고 상태 확인해줘";
      },
      onDelivered: () => { deliveredCount++; },
    });
    expect(authHeaders).toEqual(["Bearer xoxb-owner-token"]);
    expect(transcribeCalls).toBe(1);
    expect(deliveredCount).toBe(1);
    expect(readdirSync(tempRoot)).toEqual([]);
    const jobs = orchestrate.jobs.ready();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.source).toBe("mention");
    expect(jobs[0]?.text).toBe("<@UBOT> 배포 확인\n토큰 [REDACTED] 빼고 상태 확인해줘");

    // 2. Attached session mode (slack connect).
    const attached = openState({ session: JSON.stringify(["UOWNER", dir, "pane-1"]) });
    attached.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000011.000001",
      text: "",
      files: [{ name: "dm.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/dm.wav" }],
    }, baseConfig);
    await processSlackVoice(attached, baseConfig, {
      botToken: "xoxb-owner-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => "빌드 결과 알려줘",
    });
    const claimed = attached.inbox?.claim(false);
    expect(claimed?.text).toBe("빌드 결과 알려줘");
    expect(claimed?.channel).toBe("DDM");
    expect(claimed?.threadTs).toBeNull();

    // 3. Listen mode (outbox stdout line).
    const listenState = openState("listen");
    listenState.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000012.000001",
      text: "",
      files: [{ name: "listen.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/listen.wav" }],
    }, baseConfig);
    const earlyLines: string[] = [];
    listenState.drain(line => earlyLines.push(line));
    expect(earlyLines).toEqual([]);
    await processSlackVoice(listenState, baseConfig, {
      botToken: "xoxb-owner-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => "리슨 모드 테스트",
    });
    const lines: string[] = [];
    listenState.drain(line => lines.push(line));
    expect(lines).toEqual(['INBOUND dm DDM 1730000012.000001 1730000012.000001 UOWNER "리슨 모드 테스트"']);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("persists only the redacted owner caption before transcription and delivers it after restart (#282-4)", async () => {
    const dbPath = join(dir, "caption.sqlite");
    const state = openState("orchestrate", dbPath);
    state.consume({ ...scopedVoice, text: '  확인: xoxb-caption-fixture\napi_key="fixture value"  ' }, baseConfig);
    const caption = '확인: [REDACTED]\napi_key="[REDACTED]"';
    expect(state.nextVoice()?.caption).toBe(caption);
    state.close();

    const reopened = openState("orchestrate", dbPath);
    expect(reopened.nextVoice()?.caption).toBe(caption);
    expect(reopened.jobs.ready()).toEqual([]);
    await processSlackVoice(reopened, baseConfig, {
      botToken: "xoxb-fixture",
      signal: AbortSignal.timeout(3_000),
      tempRoot,
      fetch: Object.assign(async () => new Response(new Uint8Array(makePcm16kMonoWav(0.01))), {
        preconnect: globalThis.fetch.preconnect,
      }),
      transcribe: async () => "전사 완료",
    });
    expect(reopened.jobs.ready().map(job => job.text)).toEqual([`${caption}\n전사 완료`]);
    expect(reopened.nextVoice()).toBeUndefined();
    reopened.close();
    using db = new Database(dbPath, { readonly: true });
    expect(db.query("SELECT phase, caption FROM slack_voice_inputs").all()).toEqual([{ phase: "done", caption: null }]);
  });

  test("invokes the real stt.ts Whisper adapter with a mock whisper-cli binary", async () => {
    const modelFile = join(dir, "ggml-test.bin");
    const fakeWhisper = join(dir, "whisper-cli");
    const argsLog = join(dir, "whisper-args.txt");
    writeFileSync(modelFile, "dummy-whisper-model");
    writeFileSync(fakeWhisper, `#!/bin/sh
printf '%s\n' "$@" > ${JSON.stringify(argsLog)}
echo "로컬 위스퍼 전사 성공"
`, { mode: 0o700 });

    const cfg: Config = {
      ...baseConfig,
      slackVoice: {
        enabled: true,
        modelPath: modelFile,
        binary: fakeWhisper,
        language: "ko",
        maxBytes: 1_000_000,
        maxSeconds: 10,
        timeoutMs: 5_000,
      },
    };
    const state = openState("orchestrate");
    state.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000020.000001",
      text: "",
      files: [{ name: "speech.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/speech.wav" }],
    }, cfg);

    await processSlackVoice(state, cfg, {
      botToken: "xoxb-owner-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => new Response(new Uint8Array(makePcm16kMonoWav(0.5)), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      })) as unknown as typeof globalThis.fetch,
    });

    const args = (await Bun.file(argsLog).text()).trim().split("\n");
    expect(args).toContain("-m");
    expect(args).toContain(modelFile);
    expect(args).toContain("-l");
    expect(args).toContain("ko");
    expect(args).toContain("-np");
    expect(args).toContain("-nt");
    expect(state.jobs.ready().map(j => j.text)).toEqual(["로컬 위스퍼 전사 성공"]);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("converts non-WAV audio files and rejects converted audio exceeding maxSeconds", async () => {
    const state = openState("orchestrate");
    state.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000030.000001",
      text: "",
      files: [{ name: "voice.m4a", subtype: "slack_audio", mimetype: "audio/mp4", url_private_download: "https://files.slack.com/voice.m4a" }],
    }, baseConfig);

    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-owner-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "audio/mp4" },
      })) as unknown as typeof globalThis.fetch,
      convertAudio: async ({ wavPath }) => {
        writeFileSync(wavPath, makePcm16kMonoWav(1));
      },
      transcribe: async (audioPath) => {
        expect(audioPath.endsWith(".wav")).toBe(true);
        return "변환된 음성";
      },
    });
    expect(state.jobs.ready().map(j => j.text)).toEqual(["변환된 음성"]);

    // Exceeds maxSeconds (10s) after conversion.
    state.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000031.000001",
      text: "",
      files: [{ name: "too-long.m4a", mimetype: "audio/mp4", url_private_download: "https://files.slack.com/too-long.m4a" }],
    }, baseConfig);
    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-owner-token",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "audio/mp4" },
      })) as unknown as typeof globalThis.fetch,
      convertAudio: async ({ wavPath }) => {
        writeFileSync(wavPath, makePcm16kMonoWav(11));
      },
      transcribe: async () => "should not transcribe",
    });
    const notice = state.jobs.claimDelivery(Date.now());
    expect(notice?.text).toContain("10초 제한");
    expect(notice?.text).not.toContain("\n");
    expect(state.jobs.ready()).toHaveLength(1);
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("enforces Slack URL safety, strips auth on redirect, detects missing files:read, and bounds size/duration", async () => {
    const state = openState("orchestrate");

    // 1. Untrusted host never triggers fetch.
    let fetchCalls = 0;
    state.consume({
      type: "message", channel: "DDM", user: "UOWNER", ts: "1730000040.000001", text: "",
      files: [{ name: "evil.wav", mimetype: "audio/wav", url_private_download: "https://evil.example.com/evil.wav" }],
    }, baseConfig);
    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-secret",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => { fetchCalls++; return new Response(); }) as unknown as typeof globalThis.fetch,
    });
    expect(fetchCalls).toBe(0);
    const untrustedNotice = state.jobs.claimDelivery(Date.now());
    expect(untrustedNotice?.text).toContain("차단");
    state.jobs.settleDelivery(untrustedNotice!.id, { kind: "sent", ts: "1730000040.000002" });

    // 2. Redirect strips Authorization header on non-files.slack.com CDN target.
    const seenHeaders: Array<{ url: string; auth: string | null }> = [];
    state.consume({
      type: "message", channel: "DDM", user: "UOWNER", ts: "1730000041.000001", text: "",
      files: [{ name: "redir.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/redir.wav" }],
    }, baseConfig);
    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-secret",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const target = String(url);
        seenHeaders.push({ url: target, auth: new Headers(init?.headers).get("authorization") });
        if (target === "https://files.slack.com/redir.wav") {
          return new Response(null, { status: 302, headers: { location: "https://cdn.example-storage.test/audio.wav" } });
        }
        return new Response(new Uint8Array(makePcm16kMonoWav(0.5)), { status: 200, headers: { "content-type": "audio/wav" } });
      }) as unknown as typeof globalThis.fetch,
      transcribe: async () => "리다이렉트 성공",
    });
    expect(seenHeaders).toEqual([
      { url: "https://files.slack.com/redir.wav", auth: "Bearer xoxb-secret" },
      { url: "https://cdn.example-storage.test/audio.wav", auth: null },
    ]);
    expect(state.jobs.ready().map(j => j.text)).toEqual(["리다이렉트 성공"]);

    // 3. HTTP 200 text/html (missing files:read scope) posts single-line permission notice.
    state.consume({
      type: "message", channel: "DDM", user: "UOWNER", ts: "1730000042.000001", text: "",
      files: [{ name: "login.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/login.wav" }],
    }, baseConfig);
    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-secret",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => new Response("<html>Sign in</html>", {
        status: 200, headers: { "content-type": "text/html; charset=utf-8" },
      })) as unknown as typeof globalThis.fetch,
    });
    const scopeNotice = state.jobs.claimDelivery(Date.now());
    expect(scopeNotice?.text).toContain("files:read");
    expect(scopeNotice?.text).not.toContain("\n");
    state.jobs.settleDelivery(scopeNotice!.id, { kind: "sent", ts: "1730000042.000002" });

    // 4. Streaming response exceeding maxBytes aborts and cleans up temp files.
    const smallLimitConfig: Config = { ...baseConfig, slackVoice: { enabled: true, maxBytes: 2048, maxSeconds: 10, timeoutMs: 5000 } };
    state.consume({
      type: "message", channel: "DDM", user: "UOWNER", ts: "1730000043.000001", text: "",
      files: [{ name: "huge.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/huge.wav" }],
    }, smallLimitConfig);
    await processSlackVoice(state, smallLimitConfig, {
      botToken: "xoxb-secret",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => new Response(new Uint8Array(4096), {
        status: 200, headers: { "content-type": "audio/wav" },
      })) as unknown as typeof globalThis.fetch,
    });
    const sizeNotice = state.jobs.claimDelivery(Date.now());
    expect(sizeNotice?.text).toContain("2048바이트");
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("posts single-line failure notice on empty transcript or transcriber failure without forwarding empty text", async () => {
    const state = openState("orchestrate");
    const wav = makePcm16kMonoWav(0.5);
    const fetchMock = (async () => new Response(new Uint8Array(wav), {
      status: 200, headers: { "content-type": "audio/wav" },
    })) as unknown as typeof globalThis.fetch;

    state.consume({
      type: "app_mention",
      channel: "CWATCH",
      user: "UOWNER",
      ts: "1730000050.000002",
      thread_ts: "1730000050.000001",
      text: "",
      files: [{ name: "silence.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/silence.wav" }],
    }, baseConfig);

    await processSlackVoice(state, baseConfig, {
      botToken: "xoxb-secret-abc",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => "   \n  ",
    });

    expect(state.jobs.ready()).toEqual([]);
    const emptyNotice = state.jobs.claimDelivery(Date.now());
    expect(emptyNotice?.channel).toBe("CWATCH");
    expect(emptyNotice?.threadTs).toBe("1730000050.000001");
    expect(emptyNotice?.text).toContain("음성 전사에 실패했습니다:");
    expect(emptyNotice?.text).not.toMatch(/[\r\n]/);
    state.jobs.settleDelivery(emptyNotice!.id, { kind: "sent", ts: "1730000050.000003" });

    // Listen mode queues the same safe notice with the failure, so a restart still delivers it.
    const listenPath = join(dir, "listen-failure.sqlite");
    const listenState = openState("listen", listenPath);
    // A delivery an earlier `slack connect` left unsent in the same database, such as an approval prompt.
    listenState.jobs.queueDelivery("attached-ask:left", "attached:left", "DDM", "1730000040.000001", "LEFTOVER-APPROVAL");
    listenState.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000051.000001",
      text: "",
      files: [{ name: "err.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/err.wav" }],
    }, baseConfig);
    await processSlackVoice(listenState, baseConfig, {
      botToken: "xoxb-secret-abc",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: fetchMock,
      transcribe: async () => {
        throw new Error("whisper-cli crashed\nwith Bearer secret-123 at /private/path");
      },
    });
    const outboxLines: string[] = [];
    listenState.drain(line => outboxLines.push(line));
    expect(outboxLines).toEqual([]);
    listenState.close();

    const restarted = openState("listen", listenPath);
    const posts: string[] = [];
    const bodies: string[] = [];
    const http = ky.create({
      fetch: async (input, init) => {
        const request = new Request(input, init);
        posts.push(new URL(request.url).pathname);
        bodies.push(await request.text());
        return Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "30" } });
      },
    });
    const before = Date.now();
    expect(await deliverNext({ queue: restarted.voiceNotices, botUser: baseConfig.botUser, botToken: "xoxb-secret-abc",
      signal: AbortSignal.timeout(5000), http })).toBe(true);
    expect(posts).toEqual(["/api/chat.postMessage"]);
    expect(bodies[0]).toContain("1730000051.000001");
    expect(bodies[0]).not.toContain("LEFTOVER");
    // After 429 the notice waits for the requested time instead of being dropped.
    expect(restarted.voiceNotices.claimDelivery(before + 1_000)).toBeNull();
    const notice = restarted.voiceNotices.claimDelivery(before + 31_000);
    expect(notice?.channel).toBe("DDM");
    expect(notice?.threadTs).toBe("1730000051.000001");
    expect(notice?.text).toContain("음성 전사에 실패했습니다:");
    expect(notice?.text).not.toMatch(/[\r\n]/);
    expect(notice?.text).not.toContain("/private/path");
    expect(notice?.text).not.toContain("secret-123");
    restarted.voiceNotices.settleDelivery(notice!.id, { kind: "sent", ts: "1730000051.000002" });
    // The earlier mode's delivery stays queued for its own sender.
    expect(restarted.voiceNotices.claimDelivery(before + 31_000)).toBeNull();
    expect(restarted.jobs.claimDelivery(before + 31_000)?.id).toBe("attached-ask:left");
    expect(readdirSync(tempRoot)).toEqual([]);
  });

  test("preserves pending voice work on abort so a restarted receiver finishes it", async () => {
    const dbPath = join(dir, "restart.sqlite");
    const first = openState("orchestrate", dbPath);
    first.consume({
      type: "message",
      channel: "DDM",
      user: "UOWNER",
      ts: "1730000060.000001",
      text: "",
      files: [{ name: "resume.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/resume.wav" }],
    }, baseConfig);

    const abortController = new AbortController();
    const wav = makePcm16kMonoWav(0.5);
    await processSlackVoice(first, baseConfig, {
      botToken: "xoxb-secret",
      signal: abortController.signal,
      tempRoot,
      fetch: (async () => new Response(new Uint8Array(wav), {
        status: 200, headers: { "content-type": "audio/wav" },
      })) as unknown as typeof globalThis.fetch,
      transcribe: async () => {
        abortController.abort();
        throw new Error("Transcription cancelled.");
      },
    });
    expect(readdirSync(tempRoot)).toEqual([]);
    expect(first.jobs.ready()).toEqual([]);
    expect(first.nextVoice(baseConfig.ownerUser)).toBeDefined();
    first.close();

    const second = openState("orchestrate", dbPath);
    await processSlackVoice(second, baseConfig, {
      botToken: "xoxb-secret",
      signal: AbortSignal.timeout(5000),
      tempRoot,
      fetch: (async () => new Response(new Uint8Array(wav), {
        status: 200, headers: { "content-type": "audio/wav" },
      })) as unknown as typeof globalThis.fetch,
      transcribe: async () => "재시작 후 전사 완료",
    });
    expect(second.nextVoice(baseConfig.ownerUser)).toBeUndefined();
    expect(second.jobs.ready().map(j => j.text)).toEqual(["재시작 후 전사 완료"]);
  });

  test.each(["another attached session", "listen", "orchestrate"] as const)(
    "keeps accepted voice away from %s and delivers once after its session reconnects",
    async other => {
      const dbPath = join(dir, "scoped.sqlite");
      const session = attachedSession(join(dir, "a"));
      const first = openState(session, dbPath);
      first.consume(scopedVoice, baseConfig);
      const controller = new AbortController();
      const wav = new Uint8Array(makePcm16kMonoWav(0.5));
      let downloads = 0;
      let transcriptions = 0;
      let delivered = 0;
      const deps = {
        botToken: "xoxb-fixture",
        tempRoot,
        fetch: Object.assign(async () => {
          downloads++;
          return new Response(wav, { headers: { "content-type": "audio/wav" } });
        }, { preconnect: globalThis.fetch.preconnect }),
        transcribe: async () => {
          transcriptions++;
          return "세션 A의 음성 요청";
        },
        onDelivered: () => { delivered++; },
      };
      await processSlackVoice(first, baseConfig, {
        ...deps,
        signal: controller.signal,
        transcribe: async () => {
          controller.abort();
          return "종료 중에는 전달하지 않음";
        },
      });
      expect(controller.signal.aborted).toBe(true);
      expect(first.inbox?.claim(false)).toBeUndefined();
      expect(downloads).toBe(1);
      first.close();

      const wrong = openState(other === "another attached session" ? attachedSession(join(dir, "b")) : other, dbPath);
      // Replaying a previously accepted event must not reassign it to this receiver.
      wrong.consume(scopedVoice, baseConfig);
      const signal = AbortSignal.timeout(5000);
      await processSlackVoice(wrong, baseConfig, { ...deps, signal });
      const lines: string[] = [];
      wrong.drain(line => lines.push(line));
      expect({
        downloads: downloads - 1, transcriptions, delivered,
        inbox: wrong.inbox?.claim(false)?.text, jobs: wrong.jobs.ready().map(job => job.text), lines,
      }).toEqual({ downloads: 0, transcriptions: 0, delivered: 0, inbox: undefined, jobs: [], lines: [] });
      wrong.close();

      const resumed = openState(session, dbPath);
      await processSlackVoice(resumed, baseConfig, { ...deps, signal });
      expect(resumed.inbox?.claim(false)?.text).toBe("세션 A의 음성 요청");
      resumed.close();

      const restarted = openState(session, dbPath);
      restarted.consume(scopedVoice, baseConfig);
      await processSlackVoice(restarted, baseConfig, { ...deps, signal });
      expect(restarted.inbox?.claim(false)).toBeUndefined();
      expect({ downloads, transcriptions, delivered }).toEqual({ downloads: 2, transcriptions: 1, delivered: 1 });
    },
  );

  test("rejects completion of a voice request by a different attached session even with its pending ID", () => {
    const dbPath = join(dir, "completion.sqlite");
    const session = attachedSession(join(dir, "a"));
    const first = openState(session, dbPath);
    first.consume(scopedVoice, baseConfig);
    const pending = first.nextVoice(baseConfig.ownerUser);
    if (!pending) throw new Error("접수된 음성 요청이 없습니다.");
    first.close();

    const wrong = openState(attachedSession(join(dir, "b")), dbPath);
    expect(wrong.completeVoice(pending.id, "잘못된 세션의 전사", baseConfig)).toBe(false);
    wrong.failVoice(pending.id, "잘못된 세션의 실패 알림", baseConfig);
    expect(wrong.inbox?.claim(false)).toBeUndefined();
    expect(wrong.voiceNotices.claimDelivery(Date.now())).toBeNull();
    wrong.close();

    const resumed = openState(session, dbPath);
    expect(resumed.completeVoice(pending.id, "원래 세션의 전사", baseConfig)).toBe(true);
    expect(resumed.inbox?.claim(false)?.text).toBe("원래 세션의 전사");
  });

  test.each(["another attached session", "orchestrate"] as const)(
    "keeps follow-ups in an unanswered channel voice mention thread away from %s",
    other => {
      const dbPath = join(dir, "mention.sqlite");
      const session = attachedSession(join(dir, "a"));
      const root = "1730000071.000001";
      const followUp = (ts: string) =>
        ({ type: "message", channel: "CWATCH", user: baseConfig.ownerUser, ts, thread_ts: root, text: "후속 요청" });
      const first = openState(session, dbPath);
      first.consume({ type: "app_mention", channel: "CWATCH", user: baseConfig.ownerUser, ts: root, text: "<@UBOT>",
        files: [{ name: "mention.wav", mimetype: "audio/wav", url_private_download: "https://files.slack.com/mention.wav" }] },
        baseConfig);
      first.close();

      // The pending voice mention alone makes the thread A's; another receiver must not take its follow-up.
      const wrong = openState(other === "orchestrate" ? other : attachedSession(join(dir, "b")), dbPath);
      wrong.consume(followUp("1730000072.000001"), baseConfig);
      expect({ inbox: wrong.inbox?.claim(false)?.text, jobs: wrong.jobs.ready().map(job => job.text) })
        .toEqual({ inbox: undefined, jobs: [] });
      wrong.close();

      const resumed = openState(session, dbPath);
      resumed.consume(followUp("1730000073.000001"), baseConfig);
      const pending = resumed.nextVoice(baseConfig.ownerUser);
      if (!pending || !resumed.inbox) throw new Error("원래 세션에 음성 요청이 없습니다.");
      expect(resumed.completeVoice(pending.id, "원래 세션의 전사", baseConfig)).toBe(true);
      const voice = resumed.inbox.claim(false);
      if (!voice) throw new Error("전사된 요청이 없습니다.");
      resumed.inbox.reply(voice.receipt, "확인");
      expect(resumed.inbox.claim(false)?.key).toBe("m:CWATCH:1730000073.000001");
    },
  );

  test.each(["legacy schema", "one existing scope column"] as const)(
    "holds unscoped pending voice while migrating a database with %s",
    schema => {
      const dbPath = join(dir, "legacy.sqlite");
      writeFileSync(dbPath, "", { mode: 0o600 });
      {
        using db = new Database(dbPath);
        db.exec(`CREATE TABLE slack_voice_inputs (
          id INTEGER PRIMARY KEY, eventKey TEXT NOT NULL UNIQUE, channel TEXT NOT NULL,
          threadTs TEXT NOT NULL, ts TEXT NOT NULL, source TEXT NOT NULL, user TEXT NOT NULL,
          caption TEXT, filesJson TEXT,
          phase TEXT NOT NULL DEFAULT 'pending' CHECK(phase IN ('pending', 'done', 'failed')),
          error TEXT
        )`);
        db.query(`INSERT INTO slack_voice_inputs
          (id, eventKey, channel, threadTs, ts, source, user, caption, filesJson)
          VALUES (42, 'legacy', 'DDM', ?, ?, 'dm', ?, '보류할 요청', '[]')`)
          .run(scopedVoice.ts, scopedVoice.ts, baseConfig.ownerUser);
        if (schema === "one existing scope column") {
          db.exec("ALTER TABLE slack_voice_inputs ADD COLUMN receiveMode TEXT");
          db.exec("UPDATE slack_voice_inputs SET receiveMode = 'listen' WHERE id = 42");
        }
      }
      const receiver = openState("listen", dbPath);
      expect(receiver.nextVoice(baseConfig.ownerUser)?.eventKey).toBeUndefined();
      expect(receiver.completeVoice(42, "자동 배정하지 않음", baseConfig)).toBe(false);
      receiver.failVoice(42, "보류 중인 행에는 실패 알림을 만들지 않음", baseConfig);
      expect(receiver.voiceNotices.claimDelivery(Date.now())).toBeNull();

      receiver.consume(scopedVoice, baseConfig);
      const fresh = receiver.nextVoice(baseConfig.ownerUser);
      if (!fresh) throw new Error("새 음성 요청이 없습니다.");
      expect(receiver.completeVoice(fresh.id, "새 요청의 전사", baseConfig)).toBe(true);
      receiver.close();
      const restarted = openState("listen", dbPath);
      expect(restarted.nextVoice(baseConfig.ownerUser)).toBeUndefined();
      using db = new Database(dbPath, { readonly: true });
      expect(db.query("SELECT phase, caption, filesJson FROM slack_voice_inputs WHERE id = 42").get())
        .toEqual({ phase: "pending", caption: "보류할 요청", filesJson: "[]" });
    },
  );
});
