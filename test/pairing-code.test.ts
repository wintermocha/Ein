import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { recover } from "../src/slack/recovery";
import type { Policy } from "../src/slack/routing";
import { ReceiverState } from "../src/state";

const policy: Policy = {
  botUser: "UBOT", ownerUser: "UOWNER", watchChannels: [], blockedUsers: [], otherUserReplyRate: {},
};
const code = "ein-0123456789abcdef01234567";
const window = { oldest: "1800000000.000000", latest: "1800000005.000000" };
let folder: string;
let opened: ReceiverState[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "ein-pairing-"));
  opened = [];
});
afterEach(() => {
  for (const state of opened) state.close();
  rmSync(folder, { recursive: true, force: true });
});

async function recoverDm(texts: readonly string[]): Promise<unknown[]> {
  const messages = texts.map((text, index) => ({ ts: `180000000${index + 1}.000001`, text, user: "UOWNER" }));
  const events: unknown[] = [];
  const http = ky.create({
    fetch: async () => Response.json({ ok: true, messages, response_metadata: { next_cursor: "" } }),
  });
  const complete = await recover({
    botToken: "test-credential", signal: new AbortController().signal, channels: ["DDM"], threads: [], window, http,
    onIssue: () => {}, unreadable: new Set(), onUnreadable: () => {}, onEvent: event => { events.push(event); },
  });
  expect(complete).toBe(true);
  return events;
}

function open(mode: "listen" | "orchestrate"): ReceiverState {
  const state = new ReceiverState(join(folder, mode, "state.db"), "TTEAM", policy.botUser, mode);
  opened.push(state);
  return state;
}

test("recovered pairing-code DM reaches neither listen output nor orchestrate jobs", async () => {
  const events = await recoverDm([`  ${code}\n`, "report status"]);
  expect(events).toHaveLength(2);

  const listen = open("listen");
  for (const event of events) listen.consume(event, policy);
  const lines: string[] = [];
  listen.drain(line => lines.push(line));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("report status");
  expect(lines.join("\n")).not.toContain(code);

  const orchestrate = open("orchestrate");
  for (const event of events) orchestrate.consume(event, policy);
  expect(orchestrate.jobs.ready().map(job => job.text)).toEqual(["report status"]);
});

test("a DM that only contains the code inside other text is still delivered", async () => {
  const events = await recoverDm([`my code is ${code}`, `${code} please`]);
  const listen = open("listen");
  for (const event of events) listen.consume(event, policy);
  const lines: string[] = [];
  listen.drain(line => lines.push(line));
  expect(lines).toHaveLength(2);
});
