import { appendFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";

if (process.argv.includes("mcp")) { console.log("[]"); process.exit(0); }
if (process.env.EIN_APP_TOKEN || process.env.EIN_BOT_TOKEN || process.env.EIN_CONFIG) process.exit(4);
const home = process.env.HOME!;
const prompt = await Bun.stdin.text();
const input = JSON.parse(prompt.split("\n").at(-1)!);
const model = process.argv[process.argv.indexOf("--model") + 1];
const sandbox = process.argv[process.argv.indexOf("--sandbox") + 1];
const reviewer = prompt.startsWith("Independently verify");
const runner = basename(process.argv[1]!);
appendFileSync(join(home, "calls"), JSON.stringify({ runner, model, sandbox, reviewer, attempt: input.attempt, warnings: input.warnings }) + "\n");
let text = "All tests passed.";
if (reviewer) {
  if (process.argv.includes("--append-system-prompt") || (runner === "codex" && process.argv.at(-1) !== "-")) process.exit(6);
  const tools = process.argv[process.argv.indexOf("--tools") + 1];
  if (runner === "claude" ? tools !== "Read,Grep,Glob" : runner === "omo" ? tools !== "read,grep,find,ls" : sandbox !== "read-only") process.exit(5);
  const met = input.answer === "Verified project answer" && input.attempt === 2 && input.request.includes("inventory");
  text = JSON.stringify({ decision: met ? "pass" : "rework", findings: [
    { criterion: 0, met, evidence: met ? "inventory checked" : "missing count" }], feedback: met ? "" : "Count the inventory." });
  if (model === "malformed-verifier") text = '{"decision":"pass","findings":[],"feedback":""}';
} else {
  const deadline = Date.now() + 30_000;
  while (!existsSync(join(home, "continue")) && Date.now() < deadline) await Bun.sleep(10);
  if (!existsSync(join(home, "continue"))) process.exit(7);
  if (!input.criteria.length) {
    await Bun.write("result.txt", input.attempt === 1 ? "incomplete" : "ready");
  } else {
    if (input.attempt === 2 && input.feedback.includes("Count the inventory")) text = "Verified project answer";
  }
  text = JSON.stringify({ reply: text, evidence: ["internal inventory observation"] });
}
if (runner === "claude") console.log(process.argv.includes("stream-json")
  ? JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text }) : text);
else if (runner === "omo") console.log(JSON.stringify({ type: "message_end", message: {
  role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } }));
else {
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
}
