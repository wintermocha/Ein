import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { SetupError } from "../config";
import { einCommand } from "../cli-invocation";

export function hasSetupTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/** Prints setup guidance on the stream the questions use, so it always lands right before the next question. */
export function notice(text: string): void {
  process.stderr.write(text + "\n");
}

export async function askSetup(question: string, signal: AbortSignal, hidden = false): Promise<string> {
  if (!hasSetupTerminal()) throw new SetupError(`직접 사용하는 터미널에서 ${einCommand} setup을 실행하세요.`);
  signal.throwIfAborted();
  const closed = new AbortController();
  const output = hidden ? new Writable({ write(_data, _encoding, done) { done(); } }) : process.stderr;
  const prompt = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const interrupt = () => closed.abort();
  prompt.once("SIGINT", interrupt);
  prompt.once("close", interrupt);
  try {
    // readline redraws its prompt line, so a visible question must be the prompt itself to stay on screen.
    if (hidden) process.stderr.write(question + " ");
    return (await prompt.question(hidden ? "" : question + " ", { signal: AbortSignal.any([signal, closed.signal]) })).trim();
  } finally {
    prompt.close();
    if (hidden) process.stderr.write("\n");
  }
}
