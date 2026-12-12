import { z } from "zod";

export type SocketOptions = {
  readonly appToken: string;
  readonly appId: string;
  readonly signal: AbortSignal;
  /** A returned continuation runs only after the SDK has sent this envelope's acknowledgment. */
  readonly onEvent: (event: unknown, team: string, authorizations: unknown) => void | (() => void);
  readonly onRateLimited: (minute: number, team: string) => void;
  readonly onReady: () => void;
  readonly onDisconnected?: () => void;
  readonly onIssue: (reason: string) => void;
  readonly onHealthy: () => void;
};

export class SocketFailure extends Error {
  override readonly name = "SocketFailure";
}

const helloInfo = z.object({ app_id: z.string().min(1) });
const payloadType = z.object({ type: z.string(), api_app_id: z.string().nullish() });
const callback = z.object({
  team_id: z.string().nullish(),
  authorizations: z.unknown().optional(),
  event: z.looseObject({ type: z.string() }),
});
const rateLimit = z.object({
  minute_rate_limited: z.number().int().nonnegative(),
  team_id: z.string().min(1),
});

function dispatch(payload: unknown, options: SocketOptions): false | void | (() => void) {
  const tag = payloadType.safeParse(payload);
  if (!tag.success) return false;
  if (tag.data.api_app_id !== options.appId) return;
  switch (tag.data.type) {
    case "event_callback": {
      const item = callback.safeParse(payload);
      if (!item.success) return false;
      if (item.data.team_id) return options.onEvent(item.data.event, item.data.team_id, item.data.authorizations);
      return;
    }
    case "app_rate_limited": {
      const notice = rateLimit.safeParse(payload);
      if (notice.success) options.onRateLimited(notice.data.minute_rate_limited, notice.data.team_id);
      return;
    }
    default:
      return;
  }
}

export type SocketEnvelope = {
  readonly type: string;
  readonly envelope_id: string;
  readonly body: unknown;
  readonly ack: () => Promise<void>;
};

export type EndSession = (reason: string, failure?: SocketFailure) => void;
const livenessGapMs = 45_000;

/** Ein's durable intake boundary. The SDK owns the WebSocket and the envelope's ack function. */
export class SocketSession {
  #ready = false;
  #closed = false;
  #lastActivity = 0;

  constructor(private readonly options: SocketOptions, private readonly end: EndSession) {}

  hello(info: unknown): boolean {
    if (this.#closed) return false;
    const parsed = helloInfo.safeParse(info);
    if (!parsed.success || parsed.data.app_id !== this.options.appId) {
      this.finish("app_id_mismatch", new SocketFailure("Slack 앱 토큰이 설정의 app ID와 일치하는지 확인하세요."));
      return false;
    }
    if (this.#ready) return false;
    this.#ready = true;
    this.#lastActivity = Date.now();
    try {
      this.options.onReady();
      this.options.onHealthy();
      return true;
    } catch (cause) {
      this.finish("setup_failed", new SocketFailure("로컬 수신기를 시작하지 못했습니다.", { cause }));
      return false;
    }
  }

  async envelope({ type, envelope_id, body, ack }: SocketEnvelope): Promise<void> {
    if (this.#closed) return;
    if (!this.#ready || typeof envelope_id !== "string" || !envelope_id) return this.finish("invalid_socket_frame");
    let afterAck: void | (() => void) = undefined;
    if (type === "events_api") {
      try {
        const result = dispatch(body, this.options);
        if (result === false) return this.finish("invalid_event_payload");
        afterAck = result;
      } catch (cause) {
        return this.finish("processing_failed", new SocketFailure("수신한 이벤트를 처리하지 못했습니다.", { cause }));
      }
    }
    // dispatch synchronously commits new work and dedup keys (or a rate-limit notice).
    // No async agent, recovery scan or stdout operation is awaited before acknowledging.
    try { await ack(); }
    catch { return this.finish("socket_ack_failed"); }
    afterAck?.();
    if (!this.#closed && this.recordActivity()) this.finish("socket_liveness_gap");
  }

  heartbeat(): void {
    if (!this.#ready || this.#closed) return;
    if (this.recordActivity()) return this.finish("socket_liveness_gap");
    try { this.options.onHealthy(); }
    catch (cause) { this.finish("checkpoint_failed", new SocketFailure("수신 위치를 저장하지 못했습니다.", { cause })); }
  }

  private recordActivity(): boolean {
    const now = Date.now();
    const gap = now < this.#lastActivity || now - this.#lastActivity > livenessGapMs;
    this.#lastActivity = now;
    return gap;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#ready) this.options.onDisconnected?.();
  }

  finish(reason: string, error?: SocketFailure): void {
    if (this.#closed) return;
    try { this.close(); }
    catch (cause) { error = new SocketFailure("수신기 연결을 종료하지 못했습니다.", { cause }); }
    this.end(reason, error);
  }
}
