import type { Database } from "bun:sqlite";

export type ReactionMethod = "reactions.add" | "reactions.get";

export function initializeApiLimits(db: Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS slack_api_limits(method TEXT PRIMARY KEY, untilMs INTEGER NOT NULL)");
}

export function getApiLimit(db: Database, method: ReactionMethod): number {
  return db.query<{ untilMs: number }, [string]>("SELECT untilMs FROM slack_api_limits WHERE method = ?")
    .get(method)?.untilMs ?? 0;
}

export function saveApiLimit(db: Database, method: ReactionMethod, untilMs: number): void {
  db.query(`INSERT INTO slack_api_limits(method, untilMs) VALUES (?, ?)
    ON CONFLICT(method) DO UPDATE SET untilMs = MAX(untilMs, excluded.untilMs)`).run(method, untilMs);
}

export function retryAfterMs(response: Response): number {
  const header = response.headers.get("retry-after");
  const seconds = header !== null && /^\d+$/.test(header) ? Number(header) : 60;
  return Number.isSafeInteger(Date.now() + seconds * 1_000) ? Math.max(1, seconds) * 1_000 : 60_000;
}
