import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { DeliveryStore } from "./delivery-store";
import { formatChoiceSelection, type ChoiceSpec } from "./choice-spec";
import { isReactionUserAllowed, type ReactionPolicy } from "./routing";
import { compareSlackTs } from "./thread-history";

export { initializeChoiceStore, registerChoicePrompt, cancelChoicePrompt, activateChoicePromptOnSent } from "./choice-schema";

export type ChoiceScope = { readonly targetKind: "orchestrate" } | { readonly targetKind: "attached"; readonly targetId: string };
export type ChoicePrompt = {
  readonly id: number;
  readonly deliveryId: string;
  readonly targetKind: ChoiceScope["targetKind"];
  readonly targetId: string;
  readonly jobId: number | null;
  readonly sourceReceipt: string | null;
  readonly channel: string;
  readonly threadTs: string | null;
  readonly messageTs: string;
  readonly expectedUser: string;
  readonly question: string;
  readonly mode: ChoiceSpec["mode"];
  readonly options: readonly string[];
  readonly emojis: readonly string[];
  readonly confirmEmoji: string | null;
};
type PromptRow = Omit<ChoicePrompt, "options" | "emojis"> & {
  readonly optionsJson: string;
  readonly emojisJson: string;
};
export type ChoiceReaction = {
  readonly eventKey: string;
  readonly channel: string;
  readonly itemTs: string;
  readonly eventTs: string;
  readonly user: string;
  readonly reaction: string;
};
type ChoiceTarget = Pick<DeliveryStore, "queueDelivery"> & {
  answer(prompt: ChoicePrompt, text: string, ts: string, singleOption?: string): boolean;
  catchUpText(prompt: ChoicePrompt): void;
};

const notices = {
  empty: "선택된 번호가 없습니다. 번호 이모지를 먼저 고른 뒤 :white_check_mark:를 해제했다가 다시 눌러 주세요.",
  truncated: "Slack에서 전체 리액션 사용자를 확인할 수 없습니다. 선택한 항목을 텍스트로 답해 주세요.",
  ambiguous: "여러 이모지가 선택되어 있어 순서를 확인할 수 없습니다. 선택한 항목을 스레드에 텍스트로 답해 주세요.",
  lookup_failed: "Slack에서 선택한 번호를 조회할 수 없습니다. 선택한 항목을 텍스트로 답해 주세요.",
  seed_failed: "이모지 선택지를 모두 준비하지 못했습니다. 원하는 답을 텍스트로 알려 주세요.",
};
export type ChoiceNoticeReason = keyof typeof notices;
const owned = "targetKind = ? AND targetId = COALESCE(?, targetId)";

function decodePrompt({ optionsJson, emojisJson, ...row }: PromptRow): ChoicePrompt {
  return { ...row, options: JSON.parse(optionsJson), emojis: JSON.parse(emojisJson) };
}

/** One receiver owns all orchestration conversations or exactly one attached session. */
export class ChoiceStore {
  private readonly owner: [string, string | null];
  private reactionPolicy?: ReactionPolicy;
  constructor(readonly db: Database, readonly scope: ChoiceScope, private readonly target: ChoiceTarget) {
    this.owner = [scope.targetKind, scope.targetKind === "attached" ? scope.targetId : null];
  }

  pendingPrompt(id: number): ChoicePrompt | null {
    const row = this.db.query<PromptRow, [string, string | null, number]>(`SELECT * FROM slack_choice_prompts
      WHERE ${owned} AND id = ? AND status = 'pending'`).get(...this.owner, id);
    return row ? decodePrompt(row) : null;
  }

  markReconnect(): void {
    this.db.query(`UPDATE slack_choice_prompts SET needsReconcile = 1 WHERE ${owned}
      AND status IN ('queued','held','pending')`).run(...this.owner);
  }

  setReactionPolicy(policy: ReactionPolicy): void {
    this.reactionPolicy = policy;
  }

  allowsReaction(user: string): boolean {
    return isReactionUserAllowed(user, this.reactionPolicy);
  }

  mayBufferReaction(channel: string, itemTs: string, user: string, emoji: string): boolean {
    return this.allowsReaction(user) && Boolean(this.db.query(`SELECT 1 FROM slack_choice_prompts
      WHERE ${owned} AND channel = ? AND expectedUser = ?
        AND (status IN ('queued','held') OR (status = 'pending' AND needsCatchup = 1 AND messageTs = ?))
        AND (confirmEmoji = ? OR ? IN (SELECT value FROM json_each(emojisJson)))
        AND NOT EXISTS (SELECT 1 FROM slack_choice_prompts WHERE channel = ? AND messageTs = ?
          AND (status != 'pending' OR NOT (${owned}))) LIMIT 1`).get(
      ...this.owner, channel, user, itemTs, emoji, emoji, channel, itemTs, ...this.owner,
    ));
  }

  consumeReaction(event: ChoiceReaction): boolean {
    if (!this.allowsReaction(event.user)) return false;
    return this.db.transaction(() => {
      const row = this.db.query<PromptRow & { needsCatchup: number }, [string, string | null, string, string, string]>(
        `SELECT * FROM slack_choice_prompts WHERE ${owned} AND channel = ? AND messageTs = ?
          AND expectedUser = ? AND status = 'pending'`,
      ).get(...this.owner, event.channel, event.itemTs, event.user);
      if (row && !row.needsCatchup) return this.applyReaction(decodePrompt(row), event);
      // Only buffer an emoji that could belong to an outstanding question from this receiver.
      if (!this.mayBufferReaction(event.channel, event.itemTs, event.user, event.reaction)) return false;
      const insert = this.db.query(`INSERT OR IGNORE INTO slack_choice_early_reactions
        (eventKey, channel, itemTs, eventTs, user, reaction, createdAt, targetKind, targetId)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(event.eventKey, event.channel, event.itemTs,
          event.eventTs, event.user, event.reaction, Date.now(), ...this.owner);
      return insert.changes > 0;
    })();
  }

  private applyReaction(prompt: ChoicePrompt, event: ChoiceReaction): boolean {
    if (!this.allowsReaction(event.user)) return false;
    if (prompt.mode !== "multi") {
      const index = prompt.emojis.indexOf(event.reaction);
      return index >= 0 && this.resolve(prompt, [index], event.eventKey, event.eventTs);
    }
    if (event.reaction !== prompt.confirmEmoji) return false;
    return this.db.query(`INSERT OR IGNORE INTO slack_choice_confirmations(promptId, eventKey, eventTs, user, kind)
      VALUES (?, ?, ?, ?, 'confirm')`).run(prompt.id, event.eventKey, event.eventTs, event.user).changes > 0;
  }

  catchUpOwnedPrompts(): boolean {
    const pending = this.db.query<{ id: number; needsReconcile: number }, [string, string | null]>(`
      SELECT id, needsReconcile FROM slack_choice_prompts WHERE ${owned} AND status = 'pending'
        AND (needsCatchup = 1 OR needsReconcile = 1) ORDER BY id`);
    if (!pending.get(...this.owner)) return false;
    return this.db.transaction(() => {
      const rows = pending.all(...this.owner);
      for (const row of rows) {
        const prompt = this.pendingPrompt(row.id);
        if (!prompt) continue;
        this.target.catchUpText(prompt);
        const early = this.db.query<ChoiceReaction, [string, string, string, string, string | null]>(`DELETE FROM slack_choice_early_reactions
          WHERE channel = ? AND itemTs = ? AND user = ? AND targetKind = ? AND targetId IS ?
          RETURNING eventKey, channel, itemTs, eventTs, user, reaction`)
          .all(prompt.channel, prompt.messageTs, prompt.expectedUser, ...this.owner);
        for (const event of early.sort((a, b) => compareSlackTs(a.eventTs, b.eventTs))) {
          if (!this.pendingPrompt(prompt.id)) break;
          this.applyReaction(prompt, event);
        }
        if (row.needsReconcile && this.allowsReaction(prompt.expectedUser) && this.pendingPrompt(prompt.id)) {
          // A fresh key invalidates a GET still in flight. Keep its row, backoff and attempt count.
          this.db.query(`INSERT INTO slack_choice_confirmations(promptId, eventKey, eventTs, user, kind)
            VALUES (?, ?, ?, ?, 'reconcile')
            ON CONFLICT(promptId) WHERE kind = 'reconcile' AND status = 'pending'
            DO UPDATE SET eventKey = excluded.eventKey, eventTs = excluded.eventTs`).run(prompt.id, `reconcile:${prompt.id}:${randomUUID()}`,
              (Date.now() / 1_000).toFixed(6), prompt.expectedUser);
        }
        this.db.query("UPDATE slack_choice_prompts SET needsCatchup = 0, needsReconcile = 0 WHERE id = ?").run(row.id);
      }
      return rows.length > 0;
    }).immediate();
  }

  resolve(prompt: ChoicePrompt, selected: readonly number[], eventKey: string, eventTs: string): boolean {
    return this.db.transaction(() => {
      const current = this.pendingPrompt(prompt.id);
      if (!current || !this.allowsReaction(current.expectedUser)) return false;
      const [index] = selected;
      const singleOption = current.mode === "single" && selected.length === 1 && index !== undefined
        ? current.options[index] : undefined;
      if (!this.target.answer(current, formatChoiceSelection(current, selected), eventTs, singleOption)) return false;
      this.db.query(`UPDATE slack_choice_prompts SET status = 'resolved', needsCatchup = 0, needsReconcile = 0,
        resolvedAt = ?, resolvedByKey = ?, selectedJson = ? WHERE id = ?`)
        .run(Date.now(), eventKey, JSON.stringify(selected), current.id);
      return true;
    })();
  }

  sendChoiceNoticeOnce(prompt: ChoicePrompt, reason: ChoiceNoticeReason): void {
    this.db.transaction(() => {
      const updated = this.db.query(`UPDATE slack_choice_prompts SET noticeReasonsJson = json_insert(noticeReasonsJson, '$[#]', ?)
        WHERE ${owned} AND id = ? AND status = 'pending' AND ? NOT IN (SELECT value FROM json_each(noticeReasonsJson))`)
        .run(reason, ...this.owner, prompt.id, reason);
      if (updated.changes) this.target.queueDelivery(`choice-notice:${prompt.id}:${reason}`, prompt.targetId,
        prompt.channel, prompt.threadTs, notices[reason]);
    })();
  }
}
