import { createInterface } from "node:readline";
import { writeSync } from "node:fs";
import { z } from "zod";
import { PublicSetupError, type Config } from "../config";
import { ReceiverState } from "../state";

const callback = z.object({ type: z.literal("event_callback"), team_id: z.string(), event: z.object({ type: z.string() }).passthrough() });

export function writeRecord(line: string): void {
  const buffer = Buffer.from(`${line}\n`);
  for (let offset = 0; offset < buffer.length;) {
    offset += writeSync(1, buffer, offset, buffer.length - offset);
  }
}

export async function replay(config: Config): Promise<void> {
  const state = new ReceiverState(":memory:", config.team, config.botUser);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let number = 0;
  try {
    for await (const line of lines) {
      number++;
      if (!line.trim()) continue;
      let raw: unknown;
      try { raw = JSON.parse(line); }
      catch (cause) { throw new PublicSetupError(`입력 ${number}번째 줄의 JSON 문법을 확인하세요.`, { cause }); }
      const result = callback.safeParse(raw);
      if (!result.success) throw new PublicSetupError(`입력 ${number}번째 줄에 Events API 콜백이 필요합니다.`, { cause: result.error });
      if (result.data.team_id === config.team) {
        // Offline replay has no transcription worker; do not reserve an order slot for skipped audio.
        state.consume(result.data.event, config, false);
        state.drain(writeRecord);
      }
    }
  } finally {
    lines.close();
    state.close();
  }
}
