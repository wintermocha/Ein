import { setTimeout as delay } from "node:timers/promises";
import ky from "ky";
import { z } from "zod";
import { Checkpoints } from "./checkpoints";
import { processBookmarks } from "./bookmark-worker";
import { credentials, requireOrchestration, type Config, PublicSetupError, SetupError } from "../config";
import { writeRecord } from "./input";
import type { Orchestration } from "../orchestrator/orchestrator";
import { recover } from "./recovery";
import { listenSocket } from "./socket";
import { ReceiverState } from "../state";
import { runSender } from "./sender";
import type { AttachedTarget } from "./session";
import { processSlackVoice } from "./voice-worker";

const dayMs = 24 * 60 * 60 * 1000;

/** The one stderr line each receiver mode prints when its first Slack connection is ready. */
export const receiverReady = {
  listen: "Ein: Slack에 연결했습니다. 새 메시지를 기다립니다.",
  orchestrate: "Ein: Slack에 연결했습니다. 요청을 받아 에이전트에 전달합니다.",
} as const;

// One operator diagnostic per sustained outage. stdout belongs to the lead.
class Outage {
  #timer: ReturnType<typeof setTimeout> | undefined;
  fail(reason: string): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => console.error(`Ein: ${reason} (2분째). 다시 시도합니다.`), 120_000);
  }
  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

const identity = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), team_id: z.string(), user_id: z.string() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

async function verifyIdentity(config: Config, botToken: string, signal: AbortSignal) {
  const outage = new Outage();
  try {
    while (!signal.aborted) {
      let retryMs = 15_000;
      try {
        const response = await ky.post("https://slack.com/api/auth.test", {
          headers: { Authorization: `Bearer ${botToken}` },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          retry: 0, timeout: 15_000, redirect: "error", throwHttpErrors: false,
        });
        if (response.ok) {
          const parsed = identity.safeParse(await response.json());
          if (!parsed.success) throw new PublicSetupError("Slack auth.test 응답 형식을 확인할 수 없습니다.", { cause: parsed.error });
          if (parsed.data.ok) {
            if (parsed.data.user_id !== config.botUser || parsed.data.team_id !== config.team) {
              throw new PublicSetupError("봇 토큰의 워크스페이스와 사용자 정보가 설정 파일의 team 또는 botUser와 다릅니다.");
            }
            return;
          }
          if (!["internal_error", "service_unavailable", "ratelimited"].includes(parsed.data.error)) {
            throw new PublicSetupError("Slack이 봇 토큰을 거부했습니다. 토큰을 확인하세요 (auth.test).");
          }
        } else if (response.status === 429) {
          const seconds = Number(response.headers.get("Retry-After"));
          if (Number.isFinite(seconds)) retryMs = Math.max(retryMs, seconds * 1_000);
        } else if (response.status < 500) {
          throw new PublicSetupError(`Slack 인증 요청에 실패했습니다 (auth.test HTTP ${response.status}).`);
        }
      } catch (error) {
        if (error instanceof SetupError) throw error;
        if (signal.aborted) return;
      }
      outage.fail("Slack 인증 서비스에 연결할 수 없습니다");
      await delay(retryMs, undefined, { signal });
    }
  } finally {
    outage.clear();
  }
}

export async function listen(config: Config, controller: AbortController, mode: "listen" | "orchestrate" | AttachedTarget = "listen"): Promise<void> {
  const runner = mode === "orchestrate" ? requireOrchestration(config) : undefined;
  const { appToken, botToken } = credentials(config);
  const { signal } = controller;
  const state = new ReceiverState(config.stateFile, config.team, config.botUser, typeof mode === "string" ? mode :
    { session: JSON.stringify([config.ownerUser, process.cwd(), mode.id]) }, config.blockedUsers,
    mode === "listen" ? undefined : { ownerUser: config.ownerUser, hooks: config.hooks, signal });
  const bookmarkLifetime = new AbortController();
  const bookmarkSignal = AbortSignal.any([signal, bookmarkLifetime.signal]);
  let bookmarkWork: Promise<void> | undefined;
  let bookmarkWakePending = false;
  function wakeBookmarks() {
    if (!state.bookmarks || bookmarkSignal.aborted) return;
    if (bookmarkWork) { bookmarkWakePending = true; return; }
    bookmarkWakePending = false;
    bookmarkWork = processBookmarks(state.bookmarks, config, { botToken, signal: bookmarkSignal })
      .catch(failLocal).finally(() => {
        bookmarkWork = undefined;
        if (bookmarkWakePending) wakeBookmarks();
      });
  }
  const voiceLifetime = new AbortController();
  const voiceSignal = AbortSignal.any([signal, voiceLifetime.signal]);
  let voiceWork: Promise<void> | undefined;
  let voiceWakePending = false;
  const senderLifetime = new AbortController();
  let sender: Promise<void> | undefined;
  const connection = new Outage();
  const history = new Outage();
  let delivery: ReturnType<typeof setImmediate> | undefined;
  let orchestration: Orchestration | undefined;
  let attached: Awaited<ReturnType<typeof import("./session").serveAttached>> | undefined;
  let failure: SetupError | undefined;
  let nextPrune = 0;
  // Attached mode announces itself in serveAttached; reconnects stay quiet and sustained outages go through Outage.
  let ready = typeof mode === "string" ? receiverReady[mode] : undefined;
  function maintainHistory() {
    const now = Date.now();
    if (now < nextPrune) return;
    nextPrune = now + dayMs;
    try { state.pruneHistory(now - (config.retentionDays ?? 30) * dayMs); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("SQLITE_"))) throw error;
      console.error("Ein: 이전 SQLite 이력을 정리하지 못했습니다. 다음 정리 주기에 다시 시도합니다.");
    }
  }
  function failLocal(cause?: unknown) {
    failure ??= new PublicSetupError(mode === "listen"
      ? "수신 기록을 저장하거나 출력할 수 없습니다. 상태 파일 권한과 출력 파이프를 확인하세요."
      : "오케스트레이션을 중단했습니다. 상태 파일과 저장 권한을 확인하세요.", { cause });
    controller.abort();
  }
  function deliverReady() {
    wakeBookmarks();
    attached?.wake();
    if (orchestration) {
      orchestration.wake();
    } else if (mode === "listen" && !delivery) {
      delivery = setImmediate(() => {
        delivery = undefined;
        try { state.drain(writeRecord); }
        catch (cause) { failLocal(cause); }
      });
    }
  }
  function wakeVoice() {
    if (voiceSignal.aborted) return;
    if (voiceWork) { voiceWakePending = true; return; }
    voiceWakePending = false;
    voiceWork = processSlackVoice(state, config, {
      botToken,
      signal: voiceSignal,
      onDelivered: deliverReady,
    }).catch(failLocal).finally(() => {
      voiceWork = undefined;
      if (voiceWakePending) wakeVoice();
    });
  }
  function receive(event: unknown) {
    const tracked = state.consume(event, config);
    deliverReady();
    if (config.slackVoice?.enabled) wakeVoice();
    return tracked;
  }
  const now = () => (Date.now() / 1000).toFixed(6);
  const unreadable = new Set<string>();
  const checkpoints = new Checkpoints({
    read: () => state.recoveryCursor(),
    save: ts => state.setRecoveryCursor(ts),
    readLimitEnd: () => state.readLimitEnd(),
    saveRateLimit: (oldest, end) => state.saveRateLimit(oldest, end),
    clearLimit: () => state.clearLimit(),
    now,
    onFatal: failLocal,
    recover: async (window, gapSignal) => {
      const channels = [...config.watchChannels, ...state.channels()];
      if (config.ownerDm) channels.push(config.ownerDm);
      const affected = new Map<string, { channel: string; threadTs: string }>();
      const options = {
        botToken, channels, threads: state.threads(), window, signal: gapSignal,
        onEvent: receive, onIssue: (reason: string) => history.fail(reason), unreadable,
        onUnreadable: (diagnostic: string) => console.error(
          `Ein: ${diagnostic}. 이 채널은 연결 공백 복구에서 건너뜁니다. 봇의 채널 참여와 읽기 권한을 확인하세요.`),
      };
      const historyComplete = await recover({ ...options, onEvent: event => {
        const tracked = receive(event);
        if (tracked) affected.set(`${tracked.channel}/${tracked.threadTs}`, tracked);
      } });
      // Live replies could have arrived before history established that the bot owned a thread.
      const overlapComplete = gapSignal.aborted || affected.size === 0 || await recover({
        ...options, channels: [], threads: [...affected.values()], window: { oldest: window.latest, latest: now() },
      });
      const complete = historyComplete && overlapComplete && !gapSignal.aborted;
      if (complete) history.clear();
      return complete;
    },
  });
  try {
    if (mode === "listen") state.drain(writeRecord);
    await verifyIdentity(config, botToken, signal);
    if (!signal.aborted) maintainHistory();
    // Orchestrate and attached modes run their own sender. listen still owes voice-failure notices, and only those.
    if (mode === "listen") {
      sender = runSender({ queue: state.voiceNotices, botUser: config.botUser, botToken,
        signal: AbortSignal.any([signal, senderLifetime.signal]), onIssue: reason => console.error(`Ein: ${reason}`) })
        .catch(failLocal);
    }
    wakeBookmarks();
    // Even with voice disabled, settle any reservations left by the previous run.
    wakeVoice();
    if (typeof mode !== "string" && !signal.aborted) {
      const { serveAttached } = await import("./session");
      attached = await serveAttached(mode, state, config, botToken, signal, error => {
        failure = error;
        controller.abort();
      });
    }
    if (runner && !signal.aborted) {
      const { prepareOrchestration } = await import("../orchestrator/orchestrator");
      orchestration = prepareOrchestration({
        config, queue: state.jobs, progress: state.progress, choices: state.choices, runner, botToken, signal, onFatal: failLocal,
      });
    }
    if (!signal.aborted) await listenSocket({
      appToken, appId: config.appId, signal,
      onRateLimited: (minute, team) => {
        if (team === config.team) {
          checkpoints.rateLimited(minute);
          history.fail("Slack 이벤트 수신이 일시적으로 제한됐습니다");
        }
      },
      onEvent: (event, team) => { if (team === config.team) receive(event); },
      onReady: () => {
        state.choices?.markReconnect();
        state.choices?.catchUpOwnedPrompts();
        checkpoints.ready();
        orchestration?.start();
        deliverReady();
        if (ready) console.error(ready);
        ready = undefined;
      },
      onDisconnected: () => checkpoints.disconnected(),
      onHealthy: () => { connection.clear(); checkpoints.tick(); maintainHistory(); },
      onIssue: reason => connection.fail(reason),
    });
  } finally {
    bookmarkLifetime.abort();
    voiceLifetime.abort();
    senderLifetime.abort();
    try {
      await Promise.all([checkpoints.stop().catch(failLocal), orchestration?.stop(), attached?.stop(), bookmarkWork, voiceWork, sender]);
    } finally {
      if (delivery) clearImmediate(delivery);
      connection.clear();
      history.clear();
      state.close();
    }
  }
  if (failure) throw failure;
}
