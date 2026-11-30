import { spawn } from "node:child_process";

export type PaneFrame = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rows: string[];
  readonly left: string;
  readonly right: string;
  readonly dimRight: boolean;
};

const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function graphemes(text: string): string[] {
  return Array.from(segments.segment(text), part => part.segment);
}

// Herdr's full observer frame paints each row using absolute CUP positions,
// then emits a final CUP and cursor visibility before ending synchronized output.
function decodeFrame(line: string): PaneFrame | undefined {
  const frame = JSON.parse(line);
  if (frame.type !== "terminal.frame" || frame.full !== true || frame.encoding !== "ansi"
    || typeof frame.bytes !== "string" || !Number.isInteger(frame.width) || !Number.isInteger(frame.height)
    || frame.width < 1 || frame.height < 1 || frame.width * frame.height > 250_000) return;
  const ansi = Buffer.from(frame.bytes, "base64").toString("utf8")
    .replace(/\x1b\]8;[^\x1b\x07]*(?:\x07|\x1b\\)/gu, "");
  const cursor = /\x1b\[(\d+);(\d+)H(?:\x1b\[\d+ q)?\x1b\[\?25h\x1b\[\?2026l/u.exec(ansi);
  if (!cursor) return;
  const y = Number(cursor[1]) - 1, x = Number(cursor[2]) - 1;
  if (x < 0 || x >= frame.width || y < 0 || y >= frame.height) return;
  const cells = Array.from({ length: frame.height as number }, () => Array<string>(frame.width).fill(" "));
  const paint = ansi.slice(0, cursor.index);
  const positions = [...paint.matchAll(/\x1b\[(\d+);(\d+)H/gu)];
  let dim = false;
  let dimRight = true;
  for (const [index, position] of positions.entries()) {
    const row = cells[Number(position[1]) - 1];
    let col = Number(position[2]) - 1;
    const painted = paint.slice(position.index + position[0].length, positions[index + 1]?.index);
    if (!row || col < 0) return;
    for (const part of painted.split(/(\x1b\[[0-9:;]*m)/gu)) {
      if (part.startsWith("\x1b[")) {
        if (!/^\x1b\[[0-9:;]*m$/u.test(part)) return;
        dim = /^\x1b\[0;(?:1;)?2[;m]/u.test(part);
        continue;
      }
      if (/[\x00-\x1f\x7f]/u.test(part)) return;
      // ASCII runs dominate full frames. Herdr positions every cell after a wide symbol explicitly.
      const symbols = /^[\x20-\x7e]*$/u.test(part) ? part : graphemes(part);
      for (const symbol of symbols) {
        const width = Math.max(1, Bun.stringWidth(symbol));
        if (col + width > frame.width) return;
        if (Number(position[1]) - 1 === y && col >= x && !dim && symbol.trim()) dimRight = false;
        row[col] = symbol;
        for (let offset = 1; offset < width; offset++) row[col + offset] = "";
        col += width;
      }
    }
  }
  const row = cells[y]!;
  if (row[x] === "") return;
  return { x, y, width: frame.width, height: frame.height, rows: cells.map(cells => cells.join("").trimEnd()),
    left: row.slice(0, x).join(""), right: row.slice(x).join("").trimEnd(), dimRight };
}

/** A fresh read-only observer obtains the current full frame without moving focus or resizing the pane. */
export async function readPaneFrame(argv: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<PaneFrame | undefined> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { env, stdio: ["ignore", "pipe", "ignore"] });
    let bytes = "";
    let settled = false;
    function finish(frame?: PaneFrame) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child.kill("SIGKILL");
      if (signal?.aborted) reject(signal.reason);
      else resolve(frame);
    }
    const abort = () => finish();
    const timer = setTimeout(finish, 1500);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      bytes += chunk;
      if (bytes.length > 2 * 1024 * 1024) return finish();
      const newline = bytes.indexOf("\n");
      if (newline < 0) return;
      try { finish(decodeFrame(bytes.slice(0, newline))); } catch { finish(); }
    });
    child.on("error", () => finish());
    child.on("close", () => finish());
    if (signal?.aborted) abort();
  });
}
