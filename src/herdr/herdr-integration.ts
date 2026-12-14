import { herdrEnvironment } from "./herdr-environment";

/**
 * Read one agent's hook state from `herdr integration status`, whose lines look like
 * `claude: current (v11) (/path)` or `claude: not installed (/path)`.
 * Returns the state words ("current", "not installed", ...) or undefined when herdr lists no such agent.
 */
export async function herdrIntegrationState(agent: string, signal: AbortSignal): Promise<string | undefined> {
  const child = Bun.spawn(["herdr", "integration", "status"], {
    env: herdrEnvironment(), stdin: "ignore", stdout: "pipe", stderr: "ignore", signal,
  });
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  signal.throwIfAborted();
  if (code !== 0) throw new Error(`herdr integration status failed (${code}).`);
  const prefix = agent + ": ";
  const line = stdout.split("\n").find(entry => entry.startsWith(prefix));
  return line ? /^[a-z]+(?: [a-z]+)*/.exec(line.slice(prefix.length))?.[0] : undefined;
}
