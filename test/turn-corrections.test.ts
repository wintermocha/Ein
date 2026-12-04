import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createRunTurn } from "../src/orchestrator/agent-turn";
import type { RunTurn } from "../src/orchestrator/turn-contract";
import { createHarness } from "./fixtures/dispatch";

const header = z.object({ jobId: z.number(), attempt: z.number(), resultFile: z.string() });
type Frame = z.infer<typeof header>;
function reply(frame: Frame, text: string) {
  writeFileSync(frame.resultFile, JSON.stringify({ jobId: frame.jobId, attempt: frame.attempt, result: { kind: "reply", text } }));
}

test("a Slack correction reaches the reserved running turn once before the next ordinary job", async () => {
  const root = mkdtempSync(join(tmpdir(), "ein-steer-turn-"));
  const started = Promise.withResolvers<void>();
  const received = Promise.withResolvers<void>();
  let run: RunTurn;
  const h = createHarness((...args) => run(...args));
  const admissions: string[] = [];
  const handoffs: string[][] = [];
  let active: { frame: Frame; key: string } | undefined;
  let queued: { id: number; text: string } | undefined;
  try {
    run = createRunTurn({
      async ensure(ref) { return ref; },
      async prompt(_session, text, _signal, key) {
        const frame = header.parse(JSON.parse(text.split("\n", 1)[0]!.slice("EIN_TURN ".length)));
        if (!key) throw new Error("Missing turn key");
        if (!active) {
          active = { frame, key };
          started.resolve();
        } else {
          const input = text.split("\n").find(line => line.startsWith("EIN_INPUT "))!;
          const content = z.string().parse(JSON.parse(input.slice("EIN_INPUT ".length)));
          const previous = z.object({ corrections: z.array(z.string()).default([]) })
            .parse(JSON.parse(content)).corrections;
          handoffs.push(previous);
          reply(frame, previous.at(-1) ?? "후속 요청 완료");
        }
      },
      async steer(_session, key, input) {
        if (key !== active?.key) return "unavailable";
        admissions.push(input.text);
        queued = input;
        received.resolve();
        return "pending";
      },
      async inspectSteer(_session, key, id) {
        if (!active || !queued || key !== active.key || id !== queued.id) return "uncertain";
        const { jobId, attempt, resultFile } = active.frame;
        writeFileSync(resultFile, JSON.stringify({ jobId, attempt, result: { kind: "assign", project: "web" } }));
        return "confirmed";
      },
    }, root, { corrections: h.state.jobs.corrections, readThread: async () => [], pollMs: 5, timeoutMs: 3_000 });
    const thread = h.send("대상 A로 진행해 줘");
    await started.promise;
    const target = h.calls[0]!.jobId;
    h.send("다음 요청", { root: thread });
    const text = `정정 #${target} 대상 B로 변경`;
    const ts = h.send(text, { root: thread });
    h.state.consume({ type: "app_mention", channel: "CSHARED", ts, thread_ts: thread, text, user: "UOWNER" },
      { botUser: "UBOT", ownerUser: "UOWNER", watchChannels: ["CSHARED"], blockedUsers: [], otherUserReplyRate: {} });
    await received.promise;
    const progress = () => h.state.progress?.get("correction:m:CSHARED:" + ts);
    expect(progress()?.detail).toContain("반영 대기");
    expect(h.calls).toHaveLength(1);
    await h.dispatcher.idle();
    expect(progress()?.detail).toContain("전달 확인");
    expect(admissions).toEqual(["대상 B로 변경"]);
    expect(h.calls.map(call => call.jobId)).toEqual([target, target, target + 1]);
    expect(handoffs).toEqual([["대상 B로 변경"], []]);
    expect(h.settle().map(delivery => delivery.text)).toEqual(["대상 B로 변경", "후속 요청 완료"]);
  } finally {
    await h.close();
    rmSync(root, { recursive: true, force: true });
  }
});
