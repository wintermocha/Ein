import { liveChecklist, printChecklist } from "./live-checklist";

export function desktopChecklist(markdown: string, provider: string) {
  return liveChecklist(markdown, provider, "desktop");
}

if (import.meta.main) printChecklist(true);
