export type MemoryHost = "claude" | "codex" | "agy";

export type MemoryProfile = {
  model: string;
  effort?: string;
  serviceTier?: string;
};

/**
 * Snapshot of Ein's memory-agent model settings, checked on 2026-11-28.
 * These are model defaults for a separate text-cleanup request. This module
 * neither starts the memory agent nor reads a running session or memory store.
 */
export const MEMORY_PROFILE_SOURCES = {
  claude: [
    "sniffer/internal/native/types.go: Model(claude)",
    "sniffer/adapters/claude-mod/hooks/register.ts: MODEL and $.agent.register effort",
  ],
  codex: [
    "sniffer/internal/native/types.go: Model(codex)",
    "sniffer/internal/native/codex.go: turn/start effort and serviceTier",
  ],
  agy: [
    "sniffer/internal/native/types.go: Model(agy)",
    "sniffer/internal/native/agy.go: --model (effort is part of the model slug)",
  ],
} as const;

const profiles: Readonly<Record<MemoryHost, Readonly<MemoryProfile>>> = Object.freeze({
  claude: Object.freeze({ model: "claude-haiku-5-5", effort: "medium" }),
  codex: Object.freeze({ model: "gpt-6-luna", effort: "low", serviceTier: "fast" }),
  agy: Object.freeze({ model: "gemini-4-hydrogen-low" }),
});

/** Return an independent profile so caller overrides cannot alter defaults. */
export function defaultMemoryProfile(host: MemoryHost): MemoryProfile {
  const profile = profiles[host];
  if (!profile) throw new Error("메모리 모델 기본값에는 claude, codex, agy 중 하나가 필요합니다.");
  return { ...profile };
}
