import type { Database } from "bun:sqlite";
import type { Config } from "./config";
import type { JobQueue } from "./job-queue";
import type { RoutedEvent } from "./routing";

type Inbound = NonNullable<RoutedEvent["inbound"]>;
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
  constructor(private db: Database, private queue: JobQueue, private projects: Config["projects"]) {
    db.exec(`CREATE TABLE IF NOT EXISTS bookmarks (
      id INTEGER PRIMARY KEY, eventKey TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
      channel TEXT NOT NULL, itemTs TEXT NOT NULL, threadTs TEXT NOT NULL,
      phase TEXT NOT NULL DEFAULT 'lookup', decision TEXT, project TEXT
    );
    CREATE INDEX IF NOT EXISTS bookmark_work ON bookmarks(owner, id) WHERE phase IN ('lookup','saving');
    CREATE INDEX IF NOT EXISTS delivered_post ON slack_deliveries(channel, slackTs) WHERE slackTs IS NOT NULL;`);
  }

  /** Runs inside the intake transaction, before the event is acknowledged. */
  consume(event: Inbound): boolean {
    if (event.bookmarkTs) {
      this.db.query(`INSERT INTO bookmarks(eventKey, owner, channel, itemTs, threadTs) VALUES (?, ?, ?, ?, ?)`)
        .run(event.key, event.user, event.channel, event.bookmarkTs, event.threadTs);
      return true;
    }
    const command = /^북마크\s+(\d{1,15})\s+(선택|확인|취소)(?:\s+(\S+))?$/u.exec(event.text.trim());
    if (!command) return false;
    const row = this.db.query<Bookmark & { phase: string }, [number, string, string, string]>(
      "SELECT * FROM bookmarks WHERE id = ? AND owner = ? AND channel = ? AND threadTs = ?",
    ).get(Number(command[1]), event.user, event.channel, event.threadTs);
    if (!row || (row.phase !== "review" && row.phase !== "retry")) return true;
    const [, , action, project] = command;
    if (action === "취소" && !project && row.phase === "review") {
      this.finish(row, "북마크 저장을 취소했습니다.");
    } else if (action === "확인" && project && project === row.project && Object.hasOwn(this.projects, project)) {
      this.db.query("UPDATE bookmarks SET phase = 'saving' WHERE id = ?").run(row.id);
    } else if (action === "선택" && project && Object.hasOwn(this.projects, project) && row.phase === "review") {
      this.db.query("UPDATE bookmarks SET project = ? WHERE id = ?").run(project, row.id);
      this.post(row, event.key, this.preview({ ...row, project }));
    } else {
      this.post(row, event.key, row.phase === "retry" ? this.retryPrompt(row) : this.preview(row));
    }
    return true;
  }

  next(owner: string) {
    return this.db.query<BookmarkWork, [string]>(
      "SELECT * FROM bookmarks WHERE owner = ? AND phase IN ('lookup','saving') ORDER BY id LIMIT 1",
    ).get(owner);
  }

  propose(work: Bookmark, threadTs: string, decision: string) {
    const projects = Object.keys(this.projects);
    const delivered = this.db.query<{ conversation: string }, [string, string]>(
      "SELECT conversation FROM slack_deliveries WHERE channel = ? AND slackTs = ?",
    ).get(work.channel, work.itemTs);
    const bound = delivered ? this.queue.projectFor(delivered.conversation) : undefined;
    const channel = projects.find(id => this.projects[id]?.channels.includes(work.channel));
    const candidate = bound ?? channel ?? (projects.length === 1 ? projects[0] : undefined);
    const project = candidate && Object.hasOwn(this.projects, candidate) && (!channel || channel === candidate)
      ? candidate : null;
    const row = { ...work, threadTs, project, decision };
    this.db.transaction(() => {
      if (!projects.length) {
        this.finish(row, "저장할 프로젝트가 없습니다. Ein 설정의 projects에 프로젝트를 등록한 뒤 다시 북마크해 주세요.");
        return;
      }
      this.db.query("UPDATE bookmarks SET phase = 'review', threadTs = ?, decision = ?, project = ? WHERE id = ?")
        .run(threadTs, decision, project, row.id);
      this.post(row, "preview", this.preview(row));
    })();
  }

  private preview(row: Bookmark) {
    const cmd = `북마크 ${row.id}`;
    const quoted = row.decision?.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    const choices = row.channel.startsWith("D") ? " (" + Object.keys(this.projects).join(", ") + ")" : "";
    const target = row.project ? `저장할 프로젝트: ${row.project}\n확인하려면 \`${cmd} 확인 ${row.project}\`` :
      "저장할 프로젝트를 선택하세요" + choices + ".";
    return `결정 후보: ${quoted}\n${target}\n이 스레드에서 프로젝트를 고르려면 \`${cmd} 선택 프로젝트ID\`, 취소하려면 \`${cmd} 취소\`를 보내세요.`;
  }

  private post(row: Bookmark, key: string, text: string) {
    this.queue.queueDelivery(`bookmark:${row.id}:${key}`, "bookmark:" + row.id, row.channel, row.threadTs, text);
  }

  private retryPrompt(row: Bookmark) {
    return `저장 결과를 확인할 수 없습니다. Sniffer 설치와 프로젝트 설정을 확인한 뒤 이 스레드에 \`북마크 ${row.id} 확인 ${row.project}\`를 다시 보내세요.`;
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
