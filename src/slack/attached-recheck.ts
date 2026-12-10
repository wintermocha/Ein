import { Database } from "bun:sqlite";
import { SetupError, type Config } from "../config";
import { recheckHeldDelivery } from "../orchestrator/job-recheck";
import { checkReceiverIdentity, hasPrivateStateFile } from "../state-file";

type Destination = { readonly session: string } | { readonly cwd: string };
const nothingHeld = "재확인할 질문이 없습니다.";

export async function recheckAttachedQuestions(config: Config, destination: Destination, signal: AbortSignal): Promise<string> {
  if (!hasPrivateStateFile(config.stateFile)) return nothingHeld;
  using db = new Database(config.stateFile, { readwrite: true, strict: true });
  db.exec("PRAGMA busy_timeout = 200");
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'slack_choice_prompts'").get()) return nothingHeld;
  checkReceiverIdentity(db, config.team, config.botUser);
  const held = `SELECT id, conversation FROM slack_deliveries
    WHERE (id GLOB 'attached-ask:*' OR id GLOB 'check-approval:*' OR id GLOB 'task-confirm:*')
    AND status = 'held' AND terminal = 0`;
  const rows = "session" in destination
    ? db.query<{ id: string; conversation: string }, [string]>(held + " AND conversation = ? ORDER BY seq").all(destination.session)
    : db.query<{ id: string; conversation: string }, [string, string]>(held + ` AND json_valid(conversation)
      AND json_extract(conversation, '$[0]') = ? AND json_extract(conversation, '$[1]') = ? ORDER BY seq`)
      .all(config.ownerUser, destination.cwd);
  if (!rows.length) return nothingHeld;
  if (new Set(rows.map(row => row.conversation)).size > 1) {
    throw new SetupError("여러 세션에 보류된 질문이 있습니다. 해당 에이전트에서 실행하거나 EIN_AGENT_SESSION에 연결 이름을 지정하세요.");
  }
  let sent = 0;
  let retryAt = 0;
  for (const row of rows) {
    signal.throwIfAborted();
    const due = await recheckHeldDelivery(db, config, row.id, signal);
    retryAt = Math.max(retryAt, due ?? 0);
    if (db.query("SELECT 1 FROM slack_deliveries WHERE id = ? AND status = 'sent'").get(row.id)) sent++;
  }
  return `질문 게시 확인 ${sent}건, 보류 ${rows.length - sent}건.` +
    (retryAt > Date.now() ? ` ${Math.ceil((retryAt - Date.now()) / 1000)}초 후 재확인하세요.` : "");
}
