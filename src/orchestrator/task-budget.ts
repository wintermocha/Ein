import { z } from "zod";

export const taskBudgetFields = {
  maxMinutes: z.number().positive().max(Number.MAX_SAFE_INTEGER / 60_000).nullable().default(null),
  maxTokens: z.number().int().positive().nullable().default(null),
};
type Limits = { readonly maxMinutes?: number | null | undefined; readonly maxTokens?: number | null | undefined };
export type BudgetSample = {
  readonly activeMs: number;
  readonly tokens?: number | null;
  readonly warning?: number;
  readonly limit?: string;
};
const minute = 60_000;

/** Monotonic, active-only clock. Totals include the task's previous attempts. */
export class TaskBudget {
  private last: number | undefined;
  private quietMs = 0;
  private warned = false;
  private episode = 0;
  private ended = false;
  private unflushedMs = 0;
  private readonly maxMs: number;
  private readonly maxTokens: number;

  constructor(config: Limits | undefined, spec: Limits, private totals: {activeMs: number; tokens: number},
    private record: (sample: BudgetSample) => void, private clock = () => Math.floor(performance.now())) {
    this.maxMs = Math.min(config?.maxMinutes ?? Infinity, spec.maxMinutes ?? Infinity) * minute;
    this.maxTokens = Math.min(config?.maxTokens ?? Infinity, spec.maxTokens ?? Infinity);
  }

  start() {
    this.last = this.clock();
    this.check();
  }

  pause() {
    this.check();
    this.last = undefined;
    if (this.unflushedMs) {
      this.record({activeMs: this.unflushedMs});
      this.unflushedMs = 0;
    }
  }

  progress() {
    if (this.last === undefined || this.ended) return;
    this.check();
    this.quietMs = 0;
    if (this.warned) this.episode++;
    this.warned = false;
  }

  check(tokens?: number | null) {
    if (tokens !== undefined && tokens !== null) this.totals.tokens += tokens;
    if (this.last === undefined || this.ended) {
      if (tokens !== undefined) this.record({ activeMs: 0, tokens });
      return;
    }
    const now = this.clock();
    const elapsed = now - this.last;
    this.last = now;
    this.quietMs += elapsed;
    this.totals.activeMs += elapsed;
    this.unflushedMs += elapsed;
    const limit = this.totals.activeMs >= this.maxMs ? "작업의 누적 활성 시간 상한에 도달했습니다."
      : this.totals.tokens >= this.maxTokens ? "작업의 누적 토큰 상한에 도달했습니다."
      : this.quietMs >= 60 * minute ? "1시간 동안 작업 출력과 파일 변경이 없습니다." : undefined;
    const warning = !limit && !this.warned && this.quietMs >= 15 * minute;
    if (!limit && !warning && tokens === undefined && this.unflushedMs < 1000) return;
    this.record({
      activeMs: this.unflushedMs, ...(tokens !== undefined && { tokens }),
      ...(limit && { limit }), ...(warning && { warning: this.episode }),
    });
    this.unflushedMs = 0;
    if (limit) this.ended = true;
    if (warning) this.warned = true;
  }
}
