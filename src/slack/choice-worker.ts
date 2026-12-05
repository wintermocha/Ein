import { EventEmitter } from "node:events";
import { getApiLimit, saveApiLimit } from "./api-limits";
import { requestChoiceReaction, type ChoiceConnection } from "./choice-http";
import { evaluateChoiceSnapshot } from "./choice-snapshot";
import { cancelChoicePrompt, type ChoiceStore } from "./choice-store";
import { waitForWake } from "./progress";

type Row = { id: number; promptId: number; attempts: number };
type Action = (Row & { kind: "seed"; emoji: string })
  | (Row & { kind: "confirm" | "reconcile"; eventKey: string; eventTs: string });
type Options = ChoiceConnection & {
  readonly store: ChoiceStore;
  readonly now?: () => number;
  readonly onIssue?: (reason: string) => void;
  readonly onChange?: () => void;
};

function nextAction(store: ChoiceStore, now: number): Action | null {
  const { db, scope } = store;
  const target = scope.targetKind === "attached" ? scope.targetId : null;
  const eligible = `JOIN slack_choice_prompts p ON p.id = a.promptId
    WHERE p.targetKind = ? AND (? IS NULL OR p.targetId = ?) AND p.status = 'pending'
      AND p.needsCatchup = 0 AND p.needsReconcile = 0 AND a.status = 'pending' AND a.dueAt <= ?`;
  type Args = [string, string | null, string | null, number];
  const args: Args = [scope.targetKind, target, target, now];
  if (getApiLimit(db, "reactions.get") <= now) {
    const confirmation = db.query<Extract<Action, { eventKey: string }>, Args>(`
      SELECT a.id, a.promptId, a.attempts, a.kind, a.eventKey, a.eventTs
      FROM slack_choice_confirmations a ${eligible} ORDER BY a.id LIMIT 1
    `).get(...args);
    if (confirmation) return confirmation;
  }
  if (getApiLimit(db, "reactions.add") > now) return null;
  return db.query<Extract<Action, { kind: "seed" }>, Args>(`
    SELECT a.id, a.promptId, a.attempts, 'seed' AS kind, a.emoji
    FROM slack_choice_seed_reactions a ${eligible}
    AND NOT EXISTS (SELECT 1 FROM slack_choice_seed_reactions prev
      WHERE prev.promptId = a.promptId AND prev.seq < a.seq AND prev.status != 'done')
    ORDER BY a.id LIMIT 1
  `).get(...args);
}

/** One exclusive receiver drains its own questions. No transaction spans the Slack request. */
export async function stepChoice(options: Options): Promise<boolean> {
  const { store, signal } = options;
  const now = options.now ?? Date.now;
  if (signal.aborted) return false;
  if (store.catchUpOwnedPrompts()) options.onChange?.();
  const action = nextAction(store, now());
  if (!action) return false;
  const prompt = store.pendingPrompt(action.promptId);
  if (!prompt) return false;
  if (action.kind !== "seed" && !store.allowsReaction(prompt.expectedUser)) {
    store.db.query("UPDATE slack_choice_confirmations SET status = 'ignored' WHERE id = ?").run(action.id);
    return true;
  }
  const outcome = await requestChoiceReaction(options, prompt, action.kind === "seed" ? action.emoji : undefined);
  if (signal.aborted) return false;
  const db = store.db;
  const table = action.kind === "seed" ? "slack_choice_seed_reactions" : "slack_choice_confirmations";
  const issue = db.transaction(() => {
    if (!store.pendingPrompt(prompt.id) || (action.kind !== "seed" && !store.allowsReaction(prompt.expectedUser))) {
      if (action.kind !== "seed") db.query(`UPDATE slack_choice_confirmations SET status = 'ignored'
        WHERE id = ? AND status = 'pending'`).run(action.id);
      return;
    }
    if (outcome.kind === "rate_limited") {
      const at = now() + outcome.retryAfterMs;
      saveApiLimit(db, action.kind === "seed" ? "reactions.add" : "reactions.get", at);
      db.query(`UPDATE ${table} SET dueAt = ? WHERE id = ?`).run(at, action.id);
      return;
    }
    if (action.kind === "reconcile" && !db.query(`SELECT 1 FROM slack_choice_confirmations c
      JOIN slack_choice_prompts p ON p.id = c.promptId WHERE c.id = ? AND c.eventKey = ?
        AND c.status = 'pending' AND p.needsReconcile = 0`).get(action.id, action.eventKey)) return;
    if (outcome.kind === "retry" || outcome.kind === "failed") {
      const attempts = action.attempts + 1;
      if (outcome.kind === "retry" && attempts < 5) {
        db.query(`UPDATE ${table} SET attempts = ?, dueAt = ? WHERE id = ?`)
          .run(attempts, now() + 1_000 * 2 ** (attempts - 1), action.id);
        return;
      }
      db.query(`UPDATE ${table} SET status = 'failed', attempts = ? WHERE id = ?`).run(attempts, action.id);
      const reason = outcome.kind === "failed" ? outcome.reason : "retry_exhausted";
      if (reason === "message_not_found") {
        cancelChoicePrompt(db, prompt.deliveryId);
      } else if (action.kind === "seed") {
        db.query(`UPDATE slack_choice_seed_reactions SET status = 'failed'
          WHERE promptId = ? AND status = 'pending'`).run(prompt.id);
        store.sendChoiceNoticeOnce(prompt, "seed_failed");
      } else if (action.kind === "confirm") store.sendChoiceNoticeOnce(prompt, "lookup_failed");
      return `Slack choice ${action.kind} failed (${reason})`;
    }
    if (action.kind === "seed") {
      db.query("UPDATE slack_choice_seed_reactions SET status = 'done' WHERE id = ?").run(action.id);
      return;
    }
    const decision = evaluateChoiceSnapshot(prompt, outcome.reactions, action.kind);
    let status = decision.status;
    if (decision.status === "done") {
      if (!store.resolve(prompt, decision.selected, action.eventKey, action.eventTs)) status = "ignored";
    } else if (decision.notice) store.sendChoiceNoticeOnce(prompt, decision.notice);
    db.query("UPDATE slack_choice_confirmations SET status = ? WHERE id = ?").run(status, action.id);
  }).immediate();
  if (issue) options.onIssue?.(issue);
  options.onChange?.();
  return true;
}

export function startChoiceWorker(options: Options & { readonly onFatal: (error: unknown) => void }) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const events = new EventEmitter();
  const wake = () => { events.emit("change"); };
  const task = (async () => {
    while (!signal.aborted) {
      if (!await stepChoice({ ...options, signal })) await waitForWake(events, 500, signal);
    }
  })().catch(options.onFatal);
  return { wake, async stop() { controller.abort(); await task; } };
}
