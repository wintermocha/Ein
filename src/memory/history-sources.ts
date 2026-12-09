import { join } from "node:path";
import { readClaude } from "./source-claude";
import { readCodex } from "./source-codex";
import { claudeHome, codexHome, safeSourceText, type SourceItem } from "./sources";

export async function readHistory(tool: "codex" | "claude", matches?: (body: string) => boolean): Promise<SourceItem[]> {
  // Scan all attribution evidence, but retain only matching bodies until it is complete.
  const items = await (tool === "codex" ? readCodex : readClaude)([], "conversation", matches);
  const home = tool === "codex" ? codexHome() : claudeHome();
  const journal = join(home, "history.jsonl") + "#";
  const turns = join(home, "thread_history_1.sqlite") + "#";
  const bestSource = new Map<string, number>();
  return items.filter(item => {
    if (!item.folder || !safeSourceText(item.source)) return false;
    // Both tools mirror transcript prompts into an input history. Codex can
    // additionally keep a SQLite mirror. Prefer each original transcript line.
    const priority = item.source.startsWith(journal) ? 2 : item.source.startsWith(turns) ? 1 : 0;
    const key = JSON.stringify([item.folder, item.sessionId, item.body]);
    const prior = bestSource.get(key);
    if (prior !== undefined && prior < priority) return false;
    bestSource.set(key, priority);
    return true;
  });
}
