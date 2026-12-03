import { absoluteFolder, type SourceItem } from "./sources";

// An index row without its own cwd can only inherit a session's folder when
// every observed location agrees. A later turn can move to another project.
export class SessionFolders {
  private readonly folders = new Map<string, string | undefined>();
  private readonly subagents = new Set<string>();

  observe(session: string, cwd: unknown) {
    const folder = absoluteFolder(cwd);
    const conflicting = this.folders.has(session) && this.folders.get(session) !== folder;
    this.folders.set(session, conflicting ? undefined : folder);
  }

  folder(session: unknown) {
    if (typeof session === "string" && !this.isSubagent(session)) return this.folders.get(session);
  }

  markSubagent(session: string) {
    this.subagents.add(session);
  }

  isSubagent(session: unknown) {
    return typeof session === "string" && this.subagents.has(session);
  }

  locate(items: SourceItem[]) {
    return items.flatMap(item => {
      if (this.isSubagent(item.sessionId)) return [];
      const folder = !item.folder && this.folder(item.sessionId);
      return folder ? { ...item, folder } : item;
    });
  }
}
