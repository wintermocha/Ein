import { appendFileSync } from "node:fs";
import { createConnection } from "node:net";

const [mode, target, ...args] = process.argv.slice(2);
if (!target) throw new Error("Expected a fixture target");
if (mode === "record") {
  appendFileSync(target, `${JSON.stringify(args)}\n`);
} else {
  const socket = createConnection({ host: "127.0.0.1", port: Number(target) });
  const line = `${JSON.stringify(args)}\n`;
  if (mode === "hang") socket.write(line);
  else socket.end(line, () => { process.exitCode = mode === "fail" ? 7 : 0; });
}
