import { createHash } from "node:crypto";
import { join } from "node:path";
import ky, { type KyInstance } from "ky";
import { z } from "zod";
import type { BookmarkStore, BookmarkWork } from "./bookmark-store";
import type { Config } from "./config";
import { redactCredentials } from "./redaction";
import { snifferEnvironment } from "./sniffer";

const slackTs = z.string().regex(/^\d+\.\d{1,6}$/u);
const reactedMessage = z.object({
  ok: z.literal(true), type: z.literal("message"), channel: z.string(),
  message: z.object({ ts: slackTs, thread_ts: slackTs.optional(), user: z.string().optional(),
    bot_profile: z.object({ user_id: z.string().optional() }).optional(), text: z.string() }),
});
const segmenter = new Intl.Segmenter("ko", { granularity: "sentence" });
const label = /^(?:결정(?:\s*사항)?|결론|합의(?:\s*사항)?|decision)\s*[:：]\s*/iu;
const decisionVerb = /하기로|(?:결정|합의|채택|확정|통일|사용|유지|적용|도입)(?:했|한|합|하겠)|\b(?:agreed|decided|will use|we will|we'll)\b/iu;

function decisionSentence(text: string) {
  const lines = redactCredentials(text).replace(/```[\s\S]*?(?:```|$)/gu, "").split(/\r?\n/u);
  const candidates: { sentence: string; rank: number }[] = [];
  let marked = false;
  for (const line of lines) {
    const plain = line.trim().replace(/^(?:#{1,6}\s+|[-•*]\s+|\d+[.)]\s+)/u, "")
      .replace(/^\*{1,2}(결정(?:\s*사항)?|결론|합의(?:\s*사항)?|decision)([:：]?)\*{1,2}/iu, "$1$2").trim();
    if (!plain) continue;
    if (/^(?:결정(?:\s*사항)?|결론|합의(?:\s*사항)?|decision)[:：]?$/iu.test(plain)) { marked = true; continue; }
    if (line.trimStart().startsWith("#") && !label.test(plain)) continue;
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
  if (!selected) return false;
  const digest = createHash("sha256").update(JSON.stringify([
    config.team, work.channel, work.itemTs, work.project, work.decision,
  ])).digest("hex").slice(0, 32);
  const id = "bookmark-" + digest;
  const description = Array.from(work.decision).slice(0, 180).join("");
  const markdown = ["---", "schema_version: 1", "id: " + id,
    "scope_id: project:" + work.project, "description: " + JSON.stringify(description), "---", work.decision].join("\n");
  const paths = snifferEnvironment();
  const child = Bun.spawn([join(paths.EIN_HOME, "bin", "sniffer"), "memory", "save", "--input", "-",
    "--if-revision", "new", "--request-id", id], {
    cwd: selected.path, env: { HOME: process.env.HOME, PATH: process.env.PATH, ...paths,
      EIN_SNIFFER_EXPECT_PROJECT: work.project, EIN_SNIFFER_DELEGATION: "assigned" },
    stdin: new Blob([markdown]), stdout: "ignore", stderr: "ignore",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  return await child.exited === 0;
}

type Connection = { botToken: string; signal: AbortSignal; http?: KyInstance };

/** The exclusive receiver runs one drain. Pending lookups and confirmed saves survive a restart. */
export async function processBookmarks(store: BookmarkStore, config: Config, connection: Connection) {
  const { signal } = connection;
  while (!signal.aborted) {
    const work = store.next(config.ownerUser);
    if (!work) return;
    if (work.phase === "saving") {
      const saved = await saveDecision(work, config, signal).catch(() => false);
      if (signal.aborted) return;
      if (saved) store.finish(work, `${work.project} 프로젝트 기억에 결정을 저장했습니다.`);
      else store.retry(work);
      continue;
    }
    const response = await (connection.http ?? ky).get("https://slack.com/api/reactions.get", {
      searchParams: { channel: work.channel, timestamp: work.itemTs },
      headers: { Authorization: "Bearer " + connection.botToken }, redirect: "error",
      timeout: 10_000, retry: { limit: 2, maxRetryAfter: 15_000 }, signal,
    }).json<unknown>().catch(() => null);
    if (signal.aborted) return;
    const result = reactedMessage.safeParse(response);
    const message = result.success && result.data.channel === work.channel && result.data.message;
    if (!message || message.ts !== work.itemTs || (message.user ?? message.bot_profile?.user_id) !== config.botUser) {
      store.finish(work, "북마크한 아인 답변을 읽을 수 없습니다. 원문을 확인한 뒤 북마크를 다시 달아 주세요.");
      continue;
    }
    const threadTs = message.thread_ts ?? message.ts;
    const sentence = decisionSentence(message.text);
    if (sentence) store.propose(work, threadTs, sentence);
    else store.finish({ ...work, threadTs }, "이 답변에서 저장할 결정 문장을 찾지 못했습니다.");
  }
}
