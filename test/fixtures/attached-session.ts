import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const cli = join(import.meta.dir, "../../src/cli.ts");
export const wire = join(import.meta.dir, "attached-slack.ts");
const input = z.object({ channel: z.string(), thread: z.string(), message: z.string() });
// A child CLI that outlives this is stalled. Every test that spawns one sets its own limit to
// sessionTestMs, so a slow but progressing child under load is never what fails a test.
export const stallGuardMs = 30_000;
export const sessionTestMs = 2 * stallGuardMs;

/** Kill a stalled child and name the stall instead of reporting an exit code. */
export async function settled(child: {
  exited: Promise<number>; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; signalCode: NodeJS.Signals | number | null;
}) {
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (child.signalCode === "SIGKILL") throw new Error(`Child CLI stalled past ${stallGuardMs}ms: ${err}`);
  return { code, out, err };
}

export function readTurn(prompt: string) {
  const receipt = prompt.match(/\bslack reply ([\w-]+) --stdin/u)?.[1];
  const frame = prompt.split("\n").find(line => line.startsWith("Slack input: "));
  if (!frame || !receipt) throw new Error("The agent did not receive a Slack turn and reply command: " + prompt);
  return { receipt, ...input.parse(JSON.parse(frame.slice("Slack input: ".length))) };
}

export function sessionFixture(rootText = "<@UBOT> Stand by for the inventory.", agentEnv: NodeJS.ProcessEnv = {}) {
  const folder = realpathSync(mkdtempSync("/tmp/ein-attached-cli-"));
  const bin = join(folder, "bin");
  const env = { PATH: bin, HOME: folder, EIN_HOME: join(folder, ".ein"), EIN_CONFIG: join(folder, "config 'copy'.json"),
    EIN_SNIFFER_DELEGATION: "none" };
  async function run(args: string[], stdin = "") {
    const child = Bun.spawn([process.execPath, "--no-env-file", cli, ...args], {
      cwd: folder, env: { ...env, ...agentEnv }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", timeout: stallGuardMs, killSignal: "SIGKILL",
    });
    return settled(child);
  }
  async function success(args: string[], stdin?: string) {
    const result = await run(args, stdin);
    expect(result.code, result.err).toBe(0);
    return result.out;
  }

  function connect(target = ["--session", "lead"], expectedPosts = 3, parallel = false) {
    const ready = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    const posts: unknown[] = [];
    const acks: string[] = [];
    const reactions: { channel: string; name: string; timestamp: string }[] = [];
    const statusPosts: { channel: string; thread?: string; text: string; ts: string }[] = [];
    const statusUpdates: { channel: string; ts: string; text: string }[] = [];
    const waiters: { check: () => boolean; resolve: () => void }[] = [];
    const checkWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.check()) {
          waiters[i]!.resolve();
          waiters.splice(i, 1);
        }
      }
    };
    const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", wire, cli, "slack", "connect", ...target], {
      cwd: folder, env: { ...env, FIXTURE: folder, FIXTURE_ROOT_TEXT: rootText, FIXTURE_PARALLEL: parallel ? "1" : "",
        FIXTURE_MANUAL_EVENTS: agentEnv.FIXTURE_MANUAL_EVENTS ?? "",
        EIN_APP_TOKEN: "xapp-test", EIN_BOT_TOKEN: "xoxb-test" },
      // The receiver lives for the whole test; its guard only reaps it after a test timeout skipped cleanup.
      stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: sessionTestMs + stallGuardMs, killSignal: "SIGKILL",
      ipc(message: unknown) {
        if (typeof message === "string") {
          acks.push(message);
          if (message === "root") ready.resolve();
        } else if (message && typeof message === "object" && "kind" in message) {
          const typed = message as { kind: string; [key: string]: unknown };
          if (typed.kind === "reaction") reactions.push(typed as unknown as (typeof reactions)[number]);
          else if (typed.kind === "status_post") statusPosts.push(typed as unknown as (typeof statusPosts)[number]);
          else if (typed.kind === "status_update") statusUpdates.push(typed as unknown as (typeof statusUpdates)[number]);
        } else {
          posts.push(message);
          if (posts.length === expectedPosts) complete.resolve();
        }
        checkWaiters();
      },
    });
    const diagnostics = new Response(child.stderr).text();
    const until = (event: Promise<void>) => Promise.race([event, child.exited.then(async code => {
      throw new Error(`Receiver exited (${code}): ${await diagnostics}`);
    })]);
    const waitFor = (check: () => boolean) => {
      if (check()) return Promise.resolve();
      const pending = Promise.withResolvers<void>();
      waiters.push({ check, resolve: pending.resolve });
      return until(pending.promise);
    };
    return {
      child, posts, acks, reactions, statusPosts, statusUpdates,
      ready: () => until(ready.promise), complete: () => until(complete.promise), waitFor,
    };
  }

  mkdirSync(bin);
  writeFileSync(env.EIN_CONFIG, JSON.stringify({ team: "TTEST", appId: "AEIN", botUser: "UBOT", ownerUser: "UOWNER",
    watchChannels: ["CPROJECT"], otherUserReplyRate: { CPROJECT: 1 }, stateFile: "state.sqlite" }));
  return { folder, bin, run, success, connect, configFile: env.EIN_CONFIG };
}
