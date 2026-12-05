import type { ChoicePrompt } from "./choice-store";
import type { SlackReaction } from "./choice-http";

type Decision = { status: "done"; selected: number[] }
  | { status: "ignored"; notice?: "empty" | "ambiguous" }
  | { status: "failed"; notice: "truncated" };

export function evaluateChoiceSnapshot(prompt: ChoicePrompt, reactions: readonly SlackReaction[],
  kind: "confirm" | "reconcile"): Decision {
  function membership(name: string) {
    const reaction = reactions.find(item => item.name === name);
    if (!reaction) return "absent";
    if (reaction.users.includes(prompt.expectedUser)) return "selected";
    return reaction.count > reaction.users.length ? "unknown" : "absent";
  }
  if (prompt.confirmEmoji) {
    const confirm = membership(prompt.confirmEmoji);
    if (confirm === "absent") return { status: "ignored" };
    if (confirm === "unknown") return { status: "failed", notice: "truncated" };
  }
  const options = prompt.emojis.map(membership);
  if (options.includes("unknown")) return { status: "failed", notice: "truncated" };
  const selected = options.flatMap((value, index) => value === "selected" ? [index] : []);
  if (!selected.length) {
    return kind === "confirm" ? { status: "ignored", notice: "empty" } : { status: "ignored" };
  }
  if (selected.length > 1 && prompt.mode !== "multi") return { status: "ignored", notice: "ambiguous" };
  return { status: "done", selected };
}
