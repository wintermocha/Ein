import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ky from "ky";
import { z } from "zod";
import { einCommand, standalone } from "./cli-invocation";
import { loadConfig, mainHost, token, TokenFileError, type Config } from "./config";
import { expandPath } from "./cue/config";
import { childEnvironment, runCommand } from "./cue/process";
import { debugTrace } from "./debug";
import { snifferEnvironment } from "./memory/sniffer";
import { setupIdentity } from "./setup/slack";
import { herdrIntegrationState } from "./herdr/herdr-integration";

type Status = "통과" | "경고" | "실패";
type Report = (status: Status, label: string, detail: string, cause?: unknown) => void;
const deadlineMs = 8_000;
const socketTicket = z.object({ ok: z.literal(true), url: z.url({ protocol: /^wss$/ }) });

function fileInfo(path: string): { info?: Stats; error?: unknown } {
  try { return { info: lstatSync(path) }; }
  catch (error) { return { error }; }
}

function checkConfig(path: string, report: Report): Config | undefined {
  const { info, error } = fileInfo(path);
  if (!info?.isFile()) {
    report("실패", "설정 파일", `EIN_CONFIG가 읽을 수 있는 일반 파일을 가리키는지 확인하거나 ${einCommand} setup을 실행하세요.`, error);
    report("경고", "설정 파일 권한", "설정 파일을 준비한 뒤 권한을 다시 확인하세요.");
    return;
  }
  const safe = info.uid === process.getuid?.() && info.nlink === 1 && (info.mode & 0o033) === 0;
  report(safe ? "통과" : "실패", "설정 파일 권한", safe ? "소유자와 접근 권한 확인" :
    "본인이 소유한 일반 파일을 사용하고 chmod 600으로 권한을 제한하세요.");
  try {
    const config = loadConfig(path);
    report("통과", "설정 파일", "JSON 형식과 필수 필드 확인");
    if (safe) return config;
    // Diagnose the declared runners, without following credential paths from a writable config.
    const { appTokenFile, botTokenFile, ...settings } = config;
    return settings;
  } catch (cause) {
    report("실패", "설정 파일", `읽기 권한을 확인하고 ${einCommand} check로 JSON 형식과 필수 필드를 확인하세요.`, cause);
    return;
  }
}

async function checkSlack(kind: "app" | "bot", config: Config | undefined, report: Report) {
  const app = kind === "app";
  const label = app ? "Slack 앱 토큰" : "Slack 봇 토큰";
  const variable = app ? "EIN_APP_TOKEN" : "EIN_BOT_TOKEN";
  const file = app ? config?.appTokenFile : config?.botTokenFile;
  let secret: string;
  try { secret = token(kind, file); }
  catch (error) {
    report("실패", label, error instanceof TokenFileError
      ? "토큰 파일 경로와 소유자를 확인하고 chmod 600으로 읽기 권한을 제한하세요."
      : `${variable} 또는 설정의 ${kind}TokenFile에 유효한 토큰을 지정하세요.`, error);
    return;
  }
  try {
    if (app) {
      // Request a ticket without attaching another consumer to a live receiver.
      const raw = await ky.post("https://slack.com/api/apps.connections.open", {
        headers: { Authorization: "Bearer " + secret }, timeout: deadlineMs, retry: 0, redirect: "error",
        signal: AbortSignal.timeout(deadlineMs),
      }).json();
      if (!socketTicket.safeParse(raw).success) {
        report("실패", label, "앱 토큰의 connections:write 권한과 Socket Mode 활성화를 확인하세요.");
        return;
      }
      const tokenApp = /^xapp-1-(A[A-Z0-9]+)-/.exec(secret)?.[1];
      if (config && tokenApp && tokenApp !== config.appId) {
        report("실패", label, "앱 토큰과 설정의 appId가 같은 Slack 앱인지 확인하세요.");
        return;
      }
      report("통과", label, "Socket Mode 연결 URL 발급 확인");
    } else {
      const identity = await setupIdentity(secret, AbortSignal.timeout(deadlineMs));
      if (!config) {
        report("경고", label, "Slack 인증 성공. 설정 파일을 복구한 뒤 워크스페이스와 봇 일치를 확인하세요.");
        return;
      }
      if (identity.team !== config.team || identity.botUser !== config.botUser) {
        report("실패", label, "설정의 team과 botUser가 인증된 워크스페이스 및 봇과 일치하는지 확인하세요.");
        return;
      }
      report("통과", label, "Slack 인증 및 설정의 워크스페이스·봇 일치");
    }
  } catch (error) {
    report("실패", label, app ? "네트워크, 앱 토큰, connections:write 권한과 Socket Mode 설정을 확인하세요." :
      "네트워크와 봇 토큰을 확인하고 Slack 앱 설치 상태를 점검하세요.", error);
  }
}

async function checkHerdr(report: Report) {
  try {
    const output = await runCommand(["herdr", "--session", "ein", "status", "server", "--json"], { timeoutMs: deadlineMs });
    z.object({ running: z.literal(true) }).parse(JSON.parse(output));
    report("통과", "herdr", "ein 세션 서버 실행 중");
  } catch (error) {
    report("실패", "herdr", "herdr 설치와 PATH를 확인하고 herdr --session ein server로 서버를 시작하세요.", error);
  }
}

async function checkClaudeIntegration(report: Report) {
  const label = "herdr Claude 연동";
  const install = "herdr integration install claude를 실행해 Claude 세션 ID 보고 hook을 설치하세요.";
  try {
    const state = await herdrIntegrationState("claude", AbortSignal.timeout(deadlineMs));
    if (state === "current") report("통과", label, "Claude 세션 ID 보고 hook 설치 확인");
    else report("실패", label, install);
  } catch (error) {
    report("실패", label, "herdr 설치와 PATH를 확인하고 " + install, error);
  }
}

async function checkSniffer(config: Config | undefined, configPath: string, report: Report) {
  const paths = snifferEnvironment();
  const host = config?.runner === "claude" || config?.runner === "codex" ? config.runner :
    ["codex", "claude", "agy"].find(name => Bun.which(name)) ?? "codex";
  const env = childEnvironment();
  // Honor the caller's Sniffer delegation and role restrictions during the read-only check.
  for (const key of ["EIN_SNIFFER_DELEGATION", "EIN_SNIFFER_EXPECT_PROJECT", "EIN_SNIFFER_ROLE"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
    else delete env[key];
  }
  try {
    const output = await runCommand([join(paths.EIN_HOME, "bin", "sniffer"), "doctor", "--host", host], {
      timeoutMs: deadlineMs, env: { ...env, ...paths, EIN_CONFIG: configPath },
    });
    z.object({ local_capabilities_ready: z.literal(true) }).parse(JSON.parse(output));
    report("통과", "Sniffer", `${host} 로컬 연동 준비 확인`);
  } catch (error) {
    report("경고", "Sniffer", `Ein 배포 패키지 설치를 확인하고 ${einCommand} sniffer doctor --host ${host}로 점검하세요.`, error);
  }
}

async function checkCue(report: Report) {
  const cli = standalone ? [process.execPath] : [process.execPath, "--no-env-file", fileURLToPath(new URL("./cli.ts", import.meta.url))];
  try {
    await runCommand([...cli, "cue", "doctor"], { timeoutMs: deadlineMs });
    report("통과", "Cue", "음성 설정과 로컬 의존성 확인");
  } catch (error) {
    report("경고", "Cue", `${einCommand} cue doctor로 녹음 도구, STT 설정과 모델을 확인하세요.`, error);
  }
}

export async function doctor(configPath: string, debug = false): Promise<void> {
  const report: Report = (status, label, detail, cause) => {
    console.log(`[${status}] ${label} · ${detail}`);
    if (debug && cause !== undefined) console.error(debugTrace(cause));
    if (status === "실패") process.exitCode = 1;
  };
  const path = expandPath(configPath);
  const config = checkConfig(path, report);
  for (const runner of mainHost.options) {
    const selected = runner === config?.runner || (config?.taskVerification?.enabled && runner === config.taskVerification.verifierRunner);
    const available = Boolean(Bun.which(runner));
    const role = selected ? "설정된 실행기" : "선택 실행기";
    report(available ? "통과" : selected ? "실패" : "경고", runner,
      available ? `${role}를 PATH에서 확인` : `${role}를 사용하려면 ${runner}를 설치하고 PATH를 확인하세요.`);
  }
  await Promise.all([checkSlack("bot", config, report), checkSlack("app", config, report),
    checkHerdr(report), checkSniffer(config, path, report), checkCue(report),
    ...(config?.runner === "claude" ? [checkClaudeIntegration(report)] : [])]);
}
