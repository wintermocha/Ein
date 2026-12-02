import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { defaultMemoryProfile, type MemoryHost } from "../../src/cue/memory-profiles";

describe("memory model profile snapshot", () => {
  test("uses the same light models and effort as each provider's memory agent", () => {
    expect(defaultMemoryProfile("claude")).toEqual({ model: "claude-haiku-5-5", effort: "medium" });
    expect(defaultMemoryProfile("codex")).toEqual({ model: "gpt-6-luna", effort: "low", serviceTier: "fast" });
    expect(defaultMemoryProfile("agy")).toEqual({ model: "gemini-4-hydrogen-low" });
  });

  test("a caller's override cannot change the next request's default", () => {
    const customized = defaultMemoryProfile("codex");
    customized.model = "another-model";
    customized.effort = "high";
    customized.serviceTier = "another-tier";
    expect(defaultMemoryProfile("codex")).toEqual({ model: "gpt-6-luna", effort: "low", serviceTier: "fast" });
  });

  const native = new URL("../../sniffer/internal/native/types.go", import.meta.url);
  const claude = new URL("../../sniffer/adapters/claude-mod/hooks/register.ts", import.meta.url);
  const codex = new URL("../../sniffer/internal/native/codex.go", import.meta.url);
  // The standalone sample can be copied without the Go repository. Within Ein,
  // this guard catches a changed memory profile that needs a snapshot update.
  test.skipIf(![native, claude, codex].every((path) => existsSync(path)))(
    "snapshot still agrees with the actual memory-agent implementation",
    async () => {
      const [models, claudeSource, codexSource] = await Promise.all([
        readFile(native, "utf8"), readFile(claude, "utf8"), readFile(codex, "utf8"),
      ]);
      const sourceModels = new Map([...models.matchAll(/case "(claude|codex|agy)":\s*return "([^"]+)"/g)]
        .map((match) => [match[1], match[2]]));
      for (const host of ["claude", "codex", "agy"] satisfies MemoryHost[]) {
        expect(sourceModels.get(host)).toBe(defaultMemoryProfile(host).model);
      }
      expect(claudeSource.match(/prompt: SYSTEM, model: MODEL, effort: "([^"]+)"/)?.[1])
        .toBe(defaultMemoryProfile("claude").effort);
      expect(codexSource.match(/model_reasoning_effort="([^"]+)"/)?.[1])
        .toBe(defaultMemoryProfile("codex").effort);
      expect(codexSource.match(/service_tier="([^"]+)"/)?.[1])
        .toBe(defaultMemoryProfile("codex").serviceTier);
    },
  );
});
