import type { Database } from "bun:sqlite";
import type { Config } from "../config";
import type { JobQueue } from "../orchestrator/job-queue";
import type { RoutedEvent } from "./routing";
import { initializeApiLimits, getApiLimit, saveApiLimit } from "./api-limits";

type Inbound = NonNullable<RoutedEvent["inbound"]>;
export type BookmarkPolicy = { readonly botUser: string; readonly projects?: Config["projects"] };
type Bookmark = {
  readonly id: number;
  readonly channel: string;
  readonly itemTs: string;
  readonly threadTs: string;
  readonly decision: string | null;
  readonly project: string | null;
};
export type BookmarkWork = (Bookmark & { readonly phase: "lookup" }) |
  (Bookmark & { readonly phase: "saving"; readonly decision: string; readonly project: string });

export class BookmarkStore {
  constructor(private db: Database, private queue: JobQueue) {
    initializeApiLimits(db);
    db.exec(`CREATE TABLE IF NOT EXISTS bookmarks (
      id INTEGER PRIMARY KEY, eventKey TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
      channel TEXT NOT NULL, itemTs TEXT NOT NULL, threadTs TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'lookup', decision TEXT, project TEXT
    );
    CREATE INDEX IF NOT EXISTS bookmark_work ON bookmarks(owner, id) WHERE phase IN ('lookup','saving');
    CREATE INDEX IF NOT EXISTS delivered_post ON slack_deliveries(channel, slackTs) WHERE slackTs IS NOT NULL;`);
  }

  /** Runs inside the intake transaction, before the event is acknowledged. */
  consume(event: Inbound, { botUser, projects = {} }: BookmarkPolicy): boolean {
    if (event.bookmarkTs) {
      this.db.query(`INSERT INTO bookmarks(eventKey, owner, channel, itemTs, threadTs) VALUES (?, ?, ?, ?, ?)`)
        .run(event.key, event.user, event.channel, event.bookmarkTs, event.threadTs);
      return true;
    }
    const command = /^(?:<@([UW][A-Z0-9]+)(?:\|[^<>]+)?>\s*)?북마크\s+(\d{1,15})\s+(선택|확인|취소)(?:\s+(\S+))?$/u.exec(event.text.trim());
    if (!command) return false;
    const [, mention, id, action, project] = command;
    if (mention && mention !== botUser) return false;
    const row = this.db.query<Bookmark & { phase: string }, [number, string, string]>(
      "SELECT * FROM bookmarks WHERE id = ? AND owner = ? AND channel = ?",
    ).get(Number(id), event.user, event.channel);
    if (!row || (row.phase !== "review" && row.phase !== "retry")) return true;
    if (row.threadTs !== event.threadTs) {
      if (event.source === "dm") {
        this.queue.queueDelivery("bookmark:hint:" + event.key, "bookmark:" + row.id, row.channel, null,
          `북마크를 단 아인 답변의 스레드를 열고, 북마크 ${row.id} 미리보기 아래에 명령을 다시 보내 주세요.`);
      }
      return true;
    }
    if (action === "취소" && !project) {
      this.finish(row, row.phase === "retry"
        ? `북마크 재시도를 취소했습니다. 이전 요청이 이미 저장됐을 수 있으니 ${row.project} 프로젝트의 터미널에서 기억을 확인해 주세요.`
        : "북마크 저장을 취소했습니다.");
    } else if (action === "확인" && project && project === row.project && Object.hasOwn(projects, project)) {
      this.db.query("UPDATE bookmarks SET phase = 'saving' WHERE id = ?").run(row.id);
    } else if (action === "선택" && project && Object.hasOwn(projects, project) && row.phase === "review") {
      this.db.query("UPDATE bookmarks SET project = ? WHERE id = ?").run(project, row.id);
      this.post(row, event.key, this.preview({ ...row, project }, projects));
    } else {
      this.post(row, event.key, row.phase === "retry" ? this.retryPrompt(row) : this.preview(row, projects));
    }
    return true;
  }

  next(owner: string) {
    return this.db.query<BookmarkWork, [string, number]>(`
      SELECT * FROM bookmarks WHERE owner = ? AND phase IN ('lookup','saving')
      ORDER BY (phase = 'lookup' AND ?), id LIMIT 1
    `).get(owner, Number(this.lookupLimit() > Date.now()));
  }

  lookupLimit(): number {
    return getApiLimit(this.db, "reactions.get");
  }

  deferLookup(untilMs: number): void {
    saveApiLimit(this.db, "reactions.get", untilMs);
  }

  propose(work: Bookmark & { readonly decision: string }, projects: Config["projects"]) {
    const { threadTs, decision } = work;
    const ids = Object.keys(projects);
    const delivered = this.db.query<{ conversation: string }, [string, string]>(
      "SELECT conversation FROM slack_deliveries WHERE channel = ? AND slackTs = ?",
    ).get(work.channel, work.itemTs);
    const bound = delivered ? this.queue.projectFor(delivered.conversation) : undefined;
    const channel = ids.find(id => projects[id]?.channels.includes(work.channel));
    const candidate = bound ?? channel ?? (ids.length === 1 ? ids[0] : undefined);
    const project = candidate && Object.hasOwn(projects, candidate) && (!channel || channel === candidate)
      ? candidate : null;
    const row = { ...work, project };
    this.db.transaction(() => {
      if (!ids.length) {
        this.finish(row, "저장할 프로젝트가 없습니다. Ein 설정의 projects에 프로젝트를 등록한 뒤 다시 북마크해 주세요.");
        return;
      }
      this.db.query("UPDATE bookmarks SET phase = 'review', threadTs = ?, decision = ?, project = ? WHERE id = ?")
        .run(threadTs, decision, project, row.id);
      this.post(row, "preview", this.preview(row, projects));
    })();
  }

  private preview(row: Bookmark, projects: Config["projects"]) {
    const cmd = `북마크 ${row.id}`;
    const quoted = row.decision?.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const choices = row.channel.startsWith("D") ? " (" + Object.keys(projects).join(", ") + ")" : "";
    const target = row.project ? `저장할 프로젝트: ${row.project}\n확인하려면 \`${cmd} 확인 ${row.project}\`` :
      "저장할 프로젝트를 선택하세요" + choices + ".";
    return `결정 후보: ${quoted}\n${target}\n이 스레드에서 프로젝트를 고르려면 \`${cmd} 선택 프로젝트ID\`, 취소하려면 \`${cmd} 취소\`를 보내세요.`;
  }

  private post(row: Bookmark, key: string, text: string) {
    this.queue.queueDelivery(`bookmark:${row.id}:${key}`, "bookmark:" + row.id, row.channel, row.threadTs, text);
  }

  private retryPrompt(row: Bookmark) {
    return `저장 결과를 확인할 수 없습니다. Sniffer 설치와 프로젝트 설정을 확인한 뒤 이 스레드에 \`북마크 ${row.id} 확인 ${row.project}\`를 다시 보내세요. 재시도를 그만두려면 \`북마크 ${row.id} 취소\`를 보내세요.`;
  }

  retry(row: Bookmark) {
    this.db.transaction(() => {
      this.db.query("UPDATE bookmarks SET phase = 'retry' WHERE id = ?").run(row.id);
      this.post(row, "retry:" + crypto.randomUUID(), this.retryPrompt(row));
    })();
  }

  finish(row: Bookmark, text: string) {
    this.db.transaction(() => {
      this.db.query("UPDATE bookmarks SET phase = 'closed', decision = NULL WHERE id = ?").run(row.id);
      this.post(row, "result", text);
    })();
  }
}
