import { join } from "node:path";
import { readAgy } from "./source-agy";
import { readClaude } from "./source-claude";
import { readCodex } from "./source-codex";
import { claudeHome, codexHome, safeSourceText, type SourceItem, type ToolName } from "./sources";

// Higher means a mirror of the original transcript line, which loses to it.
function mirrorRank(tool: ToolName): (source: string) => number {
  if (tool === "agy") return source => source.includes("/conversation_summaries.db#") ? 1 : 0;
  const home = tool === "codex" ? codexHome() : claudeHome();
  const journal = join(home, "history.jsonl") + "#";
  const turns = join(home, "thread_history_1.sqlite") + "#";
  return source => source.startsWith(journal) ? 2 : source.startsWith(turns) ? 1 : 0;
}

export async function readHistory(tool: ToolName, matches?: (body: string) => boolean): Promise<SourceItem[]> {
  // Scan all attribution evidence, but retain only matching bodies until it is complete.
  const read = { codex: readCodex, claude: readClaude, agy: readAgy }[tool];
  const items = (await read([], "conversation", matches)).filter(item => item.folder && safeSourceText(item.source));
  const rank = mirrorRank(tool);
  // Codex and Claude mirror transcript prompts into an input history, Codex can keep a SQLite
  // mirror, and Antigravity indexes requests in conversation_summaries.db. Keep each original line.
  const key = (item: SourceItem) => JSON.stringify([item.folder, item.sessionId, item.body]);
  const best = new Map<string, number>();
  for (const item of items) best.set(key(item), Math.min(best.get(key(item)) ?? Infinity, rank(item.source)));
  return items.filter(item => rank(item.source) === best.get(key(item)));
}
