import ky from "ky";
import { z } from "zod";
import { appTokenAppId, SetupError } from "../config";
import { listenSocket, SocketFailure } from "../slack/socket";

const userId = z.string().regex(/^[UW][A-Z0-9]+$/);
const dmId = z.string().regex(/^D[A-Z0-9]+$/);
const identity = z.object({ ok: z.literal(true), team_id: z.string().regex(/^T[A-Z0-9]+$/), user_id: userId });
const directMessage = z.object({
  type: z.literal("message"), channel_type: z.literal("im"), channel: dmId, user: userId, text: z.string(),
  ts: z.string().optional(),
  subtype: z.never().optional(), bot_id: z.never().optional(), bot_profile: z.never().optional(), app_id: z.never().optional(),
  edited: z.never().optional(), hidden: z.never().optional(), thread_ts: z.never().optional(),
});
const installations = z.array(z.object({
  team_id: z.string().nullish(), user_id: z.string().nullish(), is_bot: z.boolean(),
}));
const opened = z.object({ ok: z.literal(true), url: z.url({ protocol: /^wss$/ }) });
const slackError = z.object({ ok: z.literal(false), error: z.string().regex(/^[a-z_]+$/) });

async function callSlack(method: string, token: string, signal: AbortSignal): Promise<unknown> {
  try {
    return await ky.post(`https://slack.com/api/${method}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      timeout: 15_000, redirect: "error", retry: 0,
    }).json();
  } catch {
    throw new SetupError(`Slack ${method} 요청을 완료하지 못했습니다.`);
  }
}

function errorCode(raw: unknown): string {
  const error = slackError.safeParse(raw);
  return error.success ? ` (${error.data.error})` : "";
}

export async function setupIdentity(botToken: string, signal: AbortSignal) {
  const raw = await callSlack("auth.test", botToken, signal);
  const result = identity.safeParse(raw);
  if (!result.success) throw new SetupError(`Slack auth.test에 실패했습니다${errorCode(raw)}. 봇 토큰을 확인하세요.`);
  return { team: result.data.team_id, botUser: result.data.user_id };
}

/** Asks Slack for a Socket Mode URL without connecting, which proves the app token works. */
export async function checkAppToken(appToken: string, appId: string | undefined, signal: AbortSignal): Promise<void> {
  const tokenApp = appTokenAppId(appToken);
  if (appId && tokenApp && tokenApp !== appId) {
    throw new SetupError(`선택한 앱 ${appId}가 아니라 다른 앱(${tokenApp})의 앱 토큰입니다. 같은 앱의 Basic Information에서 만든 토큰인지 확인하세요.`);
  }
  const raw = await callSlack("apps.connections.open", appToken, signal);
  if (!opened.safeParse(raw).success) {
    throw new SetupError(`Slack apps.connections.open에 실패했습니다${errorCode(raw)}. connections:write 권한의 앱 토큰인지와 Socket Mode가 켜져 있는지 확인하세요.`);
  }
}

type SetupSocket = {
  readonly appId: string;
  readonly appToken: string;
  readonly team: string;
  readonly botUser: string;
  readonly code: string;
  readonly signal: AbortSignal;
  readonly onReady: () => void;
};

export async function waitForSetupDm(options: SetupSocket) {
  const done = new AbortController();
  const signal = AbortSignal.any([options.signal, done.signal, AbortSignal.timeout(5 * 60_000)]);
  let matched: { dm: z.infer<typeof directMessage>; mismatch: boolean } | undefined;
  let ready = false;
  try {
    await listenSocket({
      appId: options.appId, appToken: options.appToken, signal,
      onReady() {
        if (!ready) options.onReady();
        ready = true;
      },
      onEvent(event, team, authorizations) {
        if (team !== options.team || signal.aborted) return;
        const dm = directMessage.safeParse(event);
        if (!dm.success || dm.data.text !== options.code || dm.data.user === options.botUser) return;
        if (matched) {
          if (matched.dm.ts !== dm.data.ts || matched.dm.channel !== dm.data.channel || matched.dm.user !== dm.data.user) return;
        } else {
          const authorized = installations.safeParse(authorizations);
          matched = { dm: dm.data, mismatch: !authorized.success || !authorized.data.some(a =>
            a.team_id === options.team && a.is_bot && a.user_id === options.botUser) };
        }
        // A redelivery can have a new envelope ID, but only its own ACK can end the wait.
        return () => { if (!signal.aborted) done.abort(); };
      },
      onRateLimited() {}, onHealthy() {}, onIssue() {},
    });
  } catch (error) {
    if (error instanceof SocketFailure) throw new SetupError(error.message);
    throw new SetupError("Slack Socket Mode 연결을 완료하지 못했습니다.");
  }
  if (options.signal.aborted) throw new SetupError("Slack 연결 확인을 중단했습니다.");
  if (matched?.mismatch) throw new SetupError("봇 토큰과 앱 토큰이 같은 Slack 앱과 워크스페이스에 속하는지 확인하세요.");
  if (!matched || !done.signal.aborted) throw new SetupError("Slack DM 확인 시간이 지났습니다. 설정을 다시 실행하세요.");
  return { ownerUser: matched.dm.user, ownerDm: matched.dm.channel };
}
