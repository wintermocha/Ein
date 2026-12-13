import { z } from "zod";
import { modelId } from "../config";
import type { SessionRef } from "../herdr/runners";
import { choiceSpecSchema, MAX_SLACK_TEXT_LENGTH, sanitizeChoicePrompt } from "../slack/choice-spec";
import { projectTask } from "./task-spec";

export class DispatchHold extends Error {}

export const ownerQuestion = z.strictObject({
  kind: z.literal("ask"), question: z.string().trim().min(1).max(MAX_SLACK_TEXT_LENGTH),
});

export const turnResultSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("cancel") }),
  z.strictObject({ kind: z.literal("assign"), project: z.string().min(1), task: projectTask.optional(), mainModel: modelId.optional() }),
  ownerQuestion.extend({
    choices: choiceSpecSchema.optional(),
  }).superRefine(({ question, choices }, ctx) => {
    if (choices && sanitizeChoicePrompt(question, choices).renderedText.length > MAX_SLACK_TEXT_LENGTH) {
      ctx.addIssue({ code: "custom", message: "Slack 질문과 선택지는 합쳐서 40,000자까지 입력하세요." });
    }
  }),
  z.strictObject({ kind: z.literal("reply"), text: z.string().trim().min(1).max(40_000) }),
  z.strictObject({ kind: z.literal("escalate"), reason: z.string().trim().min(1).max(40_000) }),
]);

export type TurnResult = z.infer<typeof turnResultSchema>;
export type ThreadWindow = {
  readonly channel: string;
  readonly threadTs: string;
  readonly after: string | null;
  readonly before: string;
};
export type ProjectMemoryEnvironment = {
  readonly EIN_CONFIG: string;
  readonly EIN_HOME: string;
  readonly EIN_SNIFFER_EXPECT_PROJECT: string;
  readonly EIN_SNIFFER_DELEGATION: "assigned";
};
export type MemoryScope =
  | { readonly kind: "workspace" }
  | {
      readonly kind: "project";
      readonly projectId: string;
      readonly projectRoot: string;
      readonly workingDirectory: string;
      readonly command: {
        readonly executable: string;
        readonly env: ProjectMemoryEnvironment;
      };
    };

export type TurnRequest = {
  readonly jobId: number;
  readonly attempt: number;
  readonly session: SessionRef;
  readonly role: "main" | "conversation" | "project";
  readonly memoryScope: MemoryScope | null;
  readonly recallQuery?: string;
  readonly input: string;
  readonly legacyInput?: () => string;
  readonly threadWindow?: ThreadWindow;
  readonly projects: readonly string[];
  readonly canAssign: boolean;
  readonly canEscalate: boolean;
  readonly canCancelPlan?: true;
  readonly verification?: "plan" | "delegate" | "review";
};

export function unavailableDecision(request: TurnRequest, result: TurnResult): string | undefined {
  switch (result.kind) {
    case "cancel":
      if (!request.canCancelPlan) return "Cancellation requires an owner response to a project plan.";
      return;
    case "assign":
      if (!request.canAssign || request.role === "project" || !request.projects.includes(result.project)) {
        return "Turn returned an unavailable project.";
      }
      if (request.verification && !result.task) return "Project delegation requires a goal and completion conditions.";
      if (!request.verification && (result.task || result.mainModel)) return "Task Verification is disabled for this assignment.";
      return;
    case "reply":
      if (request.verification === "plan") return "This project request must be delegated for verification.";
      return;
    case "escalate":
      if (!request.canEscalate || request.role === "main") return "Turn returned an unavailable escalation.";
      return;
    case "ask": return;
    default: return result satisfies never;
  }
}

export type RunTurn = (
  request: TurnRequest,
  signal: AbortSignal,
  onUpdate: (ref: SessionRef) => void,
  onThreadUnavailable?: () => void,
) => Promise<TurnResult>;
