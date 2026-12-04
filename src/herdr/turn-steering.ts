import { z } from "zod";

export const steerStatus = z.enum(["confirmed", "pending", "uncertain", "unavailable", "unsupported"]);
export type SteerStatus = z.infer<typeof steerStatus>;
export type CorrectionInput = { readonly id: number; readonly text: string };

export class NativeRpcFailure extends Error {
  constructor(readonly code?: string) { super("Native RPC refused the command."); }
}

export type NativeCommand = {
  readonly type: string;
  readonly message?: string;
  readonly expectedTurnId?: string;
  readonly clientMessageId?: string;
  readonly effectId?: string;
};
type Rpc = (command: NativeCommand) => Promise<unknown>;
const turnAdmission = z.object({ disposition: z.literal("started"), turnId: z.string().min(1) });
const receipt = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false), searched: z.literal("complete") }),
  z.object({ found: z.literal(true), effect: z.object({
    effectId: z.string(), durableSessionId: z.string(), kind: z.literal("input"),
    state: z.enum(["accepted", "applied", "done", "failed"]), outcome: z.object({ kind: z.string() }).optional(),
  }) }),
]);

// The nonce identifies an Ein turn. The corresponding native turn ID comes only
// from admission of its original prompt, never from a later readiness snapshot.
export class TurnSteering {
  private turn: { key: string; id?: string; submitted: Set<number> } | undefined;

  begin(key: string | undefined) {
    this.turn = key ? { key, submitted: new Set() } : undefined;
  }

  admitted(key: string | undefined, result: unknown) {
    if (key && this.turn?.key === key) {
      const data = turnAdmission.safeParse(result);
      if (data.success) this.turn.id = data.data.turnId;
    }
  }

  private async receipt(rpc: Rpc, nativeId: string, effectId: string): Promise<SteerStatus | "absent"> {
    const parsed = receipt.safeParse(await rpc({ type: "get_effect_status", effectId }));
    if (!parsed.success) return "unsupported";
    if (!parsed.data.found) return "absent";
    const event = parsed.data.effect;
    if (event.effectId !== effectId || event.durableSessionId !== nativeId) return "uncertain";
    switch (event.state) {
      case "accepted": return "pending";
      case "applied": return "confirmed";
      case "done": return event.outcome?.kind === "completed" ? "confirmed" : "uncertain";
      case "failed": return "uncertain";
    }
  }

  async inspect(rpc: Rpc, nativeId: string, key: string, id: number): Promise<SteerStatus> {
    const state = await this.receipt(rpc, nativeId, `ein:${key}:${id}`);
    return state === "absent" || state === "unsupported" ? "uncertain" : state;
  }

  async send(rpc: Rpc, native: {sessionId: string; isStreaming: boolean; currentTurnId?: string | undefined},
    key: string, correction: CorrectionInput): Promise<SteerStatus> {
    const active = this.turn;
    if (active?.key !== key || !native.isStreaming) return "unavailable";
    if (!active.id || !native.currentTurnId) return "unsupported";
    if (active.id !== native.currentTurnId) return "unavailable";
    const effectId = `ein:${key}:${correction.id}`;
    // Verify that this native host can report the input's receipt before sending it.
    let prior;
    try { prior = await this.receipt(rpc, native.sessionId, effectId); }
    catch (error) {
      if (error instanceof NativeRpcFailure) return "unsupported";
      throw error;
    }
    if (prior !== "absent") return prior;
    if (this.turn !== active) return "unavailable";
    // A lost reply can precede native persistence. An absent receipt alone
    // never authorizes a second submission on this reservation.
    if (active.submitted.has(correction.id)) return "uncertain";
    active.submitted.add(correction.id);
    try {
      const message = "EIN_CORRECTION " + JSON.stringify(correction.text);
      await rpc({ type: "steer", expectedTurnId: active.id, clientMessageId: effectId, message });
    } catch (error) {
      if (error instanceof NativeRpcFailure && error.code === "turn_conflict") return "unavailable";
      throw error;
    }
    return this.inspect(rpc, native.sessionId, key, correction.id);
  }
}
