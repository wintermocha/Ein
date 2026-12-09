import { z } from "zod";
import { PublicSetupError, SetupError } from "../config";
import { einCommand } from "../cli-invocation";
import { snifferJSONWithin } from "../setup/folders";
import { readHistory } from "./history-sources";

const binding = z.object({ projectId: z.string().min(1) });
const scopeBudgetMs = 2000;
const usage = `사용법: ${einCommand} history search --query <검색어>`;
const searchable = (text: string) => text.normalize("NFC").toLowerCase();
const terminalText = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu,
  ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));

export async function historyCommand(args: string[], signal: AbortSignal) {
  if ((args.length === 1 && args[0] === "--help") || (args.length === 2 && args[0] === "search" && args[1] === "--help")) {
    console.log(usage);
    return;
  }
  const [command, option, query] = args;
  if (args.length !== 3 || command !== "search" || option !== "--query" || !query?.trim()) {
    throw new PublicSetupError(usage);
  }
  const current = binding.parse(await snifferJSONWithin(["delegate"], scopeBudgetMs, signal)).projectId;
  const membership = new Map<string, boolean>();
  const needle = searchable(query.trim());
  // Checked per body so shutdown ends a long scan before any result is shown or folder is looked up.
  const matches = (body: string) => {
    signal.throwIfAborted();
    return searchable(body).includes(needle);
  };
  let found = false;
  for (const tool of ["codex", "claude", "agy"] as const) {
    for (const item of await readHistory(tool, matches)) {
      if (!item.folder) continue;
      if (!membership.has(item.folder)) {
        try {
          const candidate = binding.safeParse(await snifferJSONWithin(["delegate", "--cwd", item.folder], scopeBudgetMs, signal));
          membership.set(item.folder, candidate.data?.projectId === current);
        } catch (error) {
          if (!(error instanceof SetupError || error instanceof SyntaxError)) throw error;
          // Unknown, offline and out-of-project folders cannot establish provenance.
          membership.set(item.folder, false);
        }
      }
      if (membership.get(item.folder)) {
        console.log(`[${tool}] ${terminalText(item.source)}\n${terminalText(item.body)}\n`);
        found = true;
      }
    }
  }
  if (!found) console.log("현재 프로젝트에서 일치하는 사용자 요청을 찾지 못했습니다.");
}
