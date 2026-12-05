import { createHash } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import ky, { type KyInstance } from "ky";
import { z } from "zod";
import type { BookmarkStore, BookmarkWork } from "./bookmark-store";
import type { Config } from "../config";
import { redactCredentials } from "../redaction";
import { snifferEnvironment } from "../memory/sniffer";
import { retryAfterMs } from "./api-limits";

const slackTs = z.string().regex(/^\d+\.\d{1,6}$/u);
const reactedMessage = z.object({
  ok: z.literal(true), type: z.literal("message"), channel: z.string(),
  message: z.object({ ts: slackTs, thread_ts: slackTs.optional(), user: z.string().optional(),
    bot_profile: z.object({ user_id: z.string().optional() }).optional(), text: z.string() }),
});
const rateLimited = z.object({ ok: z.literal(false), error: z.enum(["ratelimited", "rate_limited"]) });
const segmenter = new Intl.Segmenter("ko", { granularity: "sentence" });
const label = /^(?:결정(?:\s*사항)?|결론|합의(?:\s*사항)?|decision)\s*[:：]\s*/iu;
const decisionVerb = /하기로|(?:결정|합의|채택|확정|통일|사용|유지|적용|도입)(?:했|한|합|하겠)|\b(?:agreed|decided|will use|we will|we'll)\b/iu;

function decisionSentence(text: string) {
  const lines = redactCredentials(text).replace(/```[\s\S]*?(?:```|$)/gu, "").split(/\r?\n/u);
  const candidates: { sentence: string; rank: number }[] = [];
  let marked = false;
  for (const line of lines) {
    const unquoted = line.trim().replace(/^(?:(?:>|&gt;)\s*)+/u, "");
    const plain = unquoted.replace(/^(?:#{1,6}\s+|[-•*]\s+|\d+[.)]\s+)/u, "")
      .replace(/^\*{1,2}(결정(?:\s*사항)?|결론|합의(?:\s*사항)?|decision)([:：]?)\*{1,2}/iu, "$1$2").trim();
    if (!plain) continue;
    if (/^(?:결정(?:\s*사항)?|결론|합의(?:\s*사항)?|decision)[:：]?$/iu.test(plain)) { marked = true; continue; }
    if (unquoted.startsWith("#") && !label.test(plain)) continue;
    const explicit = marked || label.test(plain);
    marked = false;
    for (const { segment } of segmenter.segment(plain.replace(label, ""))) {
      const sentence = segment.trim().normalize("NFC")
        .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
      if (sentence && !/[?？:]$/u.test(sentence) && sentence.length <= 3000) {
        candidates.push({ sentence, rank: explicit ? 2 : decisionVerb.test(sentence) ? 1 : 0 });
      }
    }
  }
  return candidates.sort((a, b) => b.rank - a.rank)[0]?.sentence;
}

type Saving = Extract<BookmarkWork, { phase: "saving" }>;

async function saveDecision(work: Saving, config: Config, signal: AbortSignal) {
  const selected = Object.hasOwn(config.projects, work.project) && config.projects[work.project];
  if (!selected) return "project no longer registered";
  const digest = createHash("sha256").update(JSON.stringify([
    config.team, work.channel, work.itemTs, work.project, work.decision,
  ])).digest("hex").slice(0, 32);
  const id = "bookmark-" + digest;
  const description = Array.from(work.decision).slice(0, 180).join("");
  const markdown = ["---", "schema_version: 1", "id: " + id,
    "scope_id: project:" + work.project, "description: " + JSON.stringify(description), "---", work.decision].join("\n");
  const paths = snifferEnvironment();
  const timeout = AbortSignal.timeout(30_000);
  try {
    const child = Bun.spawn([join(paths.EIN_HOME, "bin", "sniffer"), "memory", "save", "--input", "-",
      "--if-revision", "new", "--request-id", id], {
      cwd: selected.path, env: { HOME: process.env.HOME, PATH: process.env.PATH, ...paths,
        EIN_SNIFFER_EXPECT_PROJECT: work.project, EIN_SNIFFER_DELEGATION: "assigned" },
      stdin: new Blob([markdown]), stdout: "ignore", stderr: "ignore", signal: AbortSignal.any([signal, timeout]),
    });
    const code = await child.exited;
    if (timeout.aborted) return "Sniffer timed out";
    return code === 0 ? undefined : `Sniffer exited with code ${code}`;
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ENOENT") return "Sniffer executable or project directory missing (ENOENT)";
      if (error.code === "EACCES" || error.code === "EPERM") return "permission denied running Sniffer";
    }
    return "could not run Sniffer";
  }
}

type Connection = { botToken: string; signal: AbortSignal; http?: KyInstance };

/** The exclusive receiver runs one drain. Pending lookups and confirmed saves survive a restart. */
export async function processBookmarks(store: BookmarkStore, config: Config, connection: Connection) {
  const { signal } = connection;
  while (!signal.aborted) {
    const work = store.next(config.ownerUser);
    if (!work) return;
    if (work.phase === "saving") {
      const failure = await saveDecision(work, config, signal);
      if (signal.aborted) return;
      if (failure) {
        console.error(`Ein: bookmark ${work.id} memory save failed (${failure})`);
        store.retry(work);
      } else store.finish(work, `${work.project} 프로젝트 기억에 결정을 저장했습니다.`);
      continue;
    }
    const remaining = store.lookupLimit() - Date.now();
    if (remaining > 0) {
      // A local memory save can become ready while Slack lookups are rate limited.
      await delay(Math.min(remaining, 1_000), undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
      continue;
    }
    const response = await (connection.http ?? ky).get("https://slack.com/api/reactions.get", {
      searchParams: { channel: work.channel, timestamp: work.itemTs },
      headers: { Authorization: "Bearer " + connection.botToken }, redirect: "error",
      timeout: 10_000, retry: { limit: 2, statusCodes: [408, 500, 502, 503, 504] }, signal,
      throwHttpErrors: status => status !== 429 && status >= 400,
      hooks: { beforeRetry: [() => store.lookupLimit() > Date.now() ? ky.stop : undefined] },
    }).catch(() => null);
    if (signal.aborted) return;
    // ky.stop keeps this lookup pending if a sibling worker received a 429 during backoff.
    if (response === undefined) continue;
    const raw: unknown = response?.ok ? await response.json().catch(() => null) : null;
    if (response && !response.ok) await response.body?.cancel();
    if (signal.aborted) return;
    if (response && (response.status === 429 || rateLimited.safeParse(raw).success)) {
      store.deferLookup(Date.now() + retryAfterMs(response));
      continue;
    }
    const result = reactedMessage.safeParse(raw);
    const message = result.success && result.data.channel === work.channel && result.data.message;
    if (!message || message.ts !== work.itemTs || (message.user ?? message.bot_profile?.user_id) !== config.botUser) {
      store.finish(work, "북마크한 아인 답변을 읽을 수 없습니다. 원문을 확인한 뒤 북마크를 다시 달아 주세요.");
      continue;
    }
    const threadTs = message.thread_ts ?? message.ts;
    const sentence = decisionSentence(message.text);
    if (sentence) store.propose({ ...work, threadTs, decision: sentence }, config.projects);
    else store.finish({ ...work, threadTs }, "이 답변에서 저장할 결정 문장을 찾지 못했습니다.");
  }
}
