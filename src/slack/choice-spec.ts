import { z } from "zod";
import { redactCredentials } from "../redaction";

export const NUMERIC_CHOICE_EMOJIS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"] as const;
export const YESNO_CHOICE_EMOJIS = ["o", "x"] as const;
export const MULTI_CONFIRM_EMOJI = "white_check_mark";
export const DEFAULT_YESNO_OPTIONS = ["예", "아니오"] as const;
export const MAX_SLACK_TEXT_LENGTH = 40_000;

const label = z.string().trim().min(1).max(500);
const numericOptions = z.array(label).min(2).max(9);
export const choiceSpecSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("single"), options: numericOptions }),
  z.strictObject({ mode: z.literal("multi"), options: numericOptions }),
  z.strictObject({ mode: z.literal("yesno"), options: z.tuple([label, label]).optional() }),
]);
export type ChoiceSpec = z.infer<typeof choiceSpecSchema>;

type ChoiceLabels = {
  readonly mode: ChoiceSpec["mode"];
  readonly question: string;
  readonly options: readonly string[];
  readonly emojis: readonly string[];
  readonly confirmEmoji: string | null;
};

export function renderChoiceMessage(choices: ChoiceLabels): string {
  const lines = choices.options.map((option, index) => `:${choices.emojis[index]}: ${option}`);
  if (choices.confirmEmoji) lines.push(`원하는 번호를 고른 뒤 :${choices.confirmEmoji}:로 확정해 주세요.`);
  return [choices.question, "", ...lines].join("\n");
}

export function sanitizeChoicePrompt(question: string, spec: ChoiceSpec) {
  const options = (spec.options ?? DEFAULT_YESNO_OPTIONS).map(option => redactCredentials(option.trim()));
  const choices = {
    mode: spec.mode, question: redactCredentials(question.trim()), options,
    emojis: spec.mode === "yesno" ? YESNO_CHOICE_EMOJIS : NUMERIC_CHOICE_EMOJIS.slice(0, options.length),
    confirmEmoji: spec.mode === "multi" ? MULTI_CONFIRM_EMOJI : null,
  };
  return { ...choices, renderedText: renderChoiceMessage(choices) };
}

export type SanitizedChoicePrompt = ReturnType<typeof sanitizeChoicePrompt>;

export function formatChoiceSelection(prompt: ChoiceLabels, selected: readonly number[]): string {
  const summary = Array.from(prompt.question.replace(/\s+/gu, " ").trim()).slice(0, 120).join("");
  const heading = `[이모지 선택] 질문: "${summary}"`;
  const labels = selected.map(index => prompt.mode === "yesno"
    ? `${index === 0 ? "O" : "X"} (${prompt.options[index]})`
    : `${index + 1}. ${prompt.options[index]}`);
  return prompt.mode === "multi" ? [heading, ...labels.map(value => "- " + value)].join("\n")
    : `${heading} / 선택: ${labels[0]}`;
}
