import { loadConfig } from "../src/config";
import { snifferEnvironment } from "../src/memory/sniffer";

export async function desktopCommand(args: string[]) {
  const [action, ...rest] = args;
  if (action === "terminal" && !rest.length) {
    const { projectTerminal } = await import("./terminal");
    return projectTerminal();
  }
  if (action === "slack-agent") {
    const { startSlackAgent } = await import("./slack-agent");
    return startSlackAgent(rest);
  }
  if (action === "workspace" && !rest.length) {
    const { prepareSetupWorkspace } = await import("../src/setup/workspace");
    const { herdrWorkspace = "Ein" } = loadConfig(snifferEnvironment().EIN_CONFIG);
    console.log(await prepareSetupWorkspace(herdrWorkspace, AbortSignal.timeout(10_000)));
    return;
  }
  if (action === "cue") {
    const { desktopCue } = await import("./cue");
    return desktopCue(rest);
  }
  if (action === "draft") {
    const { desktopDraft } = await import("./draft");
    return desktopDraft(rest);
  }
  const { managePanel } = await import("./install");
  return managePanel(args);
}
