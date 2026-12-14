import { describe, it, expect, beforeEach, vi } from "vitest";

const mockCreate = vi.fn();

vi.mock("@anthropic-ai/sdk", () => {
  const MockAnthropic = vi.fn(function () {
    return { messages: { create: mockCreate } };
  });
  return { default: MockAnthropic };
});

import Anthropic from "@anthropic-ai/sdk";
import { createClaudeProvider, clearClaudeProvider, supportsEffort, CLAUDE_MAX_TOKENS } from "./claudeProvider";

const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 };
const reply = (text: string, extra: Record<string, unknown> = {}) => ({
  content: [
    { type: "thinking", thinking: "" },
    { type: "text", text },
  ],
  stop_reason: "end_turn",
  usage,
  ...extra,
});

describe("claudeProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearClaudeProvider();
  });

  it("builds the client with bounded timeout and one retry", () => {
    createClaudeProvider("sk-ant", "claude-haiku-5-5");
    expect(Anthropic).toHaveBeenCalledWith({
      apiKey: "sk-ant",
      dangerouslyAllowBrowser: true,
      timeout: 120_000,
      maxRetries: 1,
    });
  });

  it("caches the system prompt, leaves room for thinking and returns the text after thinking", async () => {
    mockCreate.mockResolvedValue(reply("ciao"));
    const provider = createClaudeProvider("k", "claude-sonnet-5-5");
    const out = await provider.complete({
      systemPrompt: "soul + rules",
      userContent: "hi",
      conversationHistory: [{ role: "assistant", content: "prev" }],
    });
    expect(out).toBe("ciao");
    const params = mockCreate.mock.calls[0][0];
    expect(params.max_tokens).toBe(CLAUDE_MAX_TOKENS);
    expect(params.system).toEqual([{ type: "text", text: "soul + rules", cache_control: { type: "ephemeral" } }]);
    expect(params.messages).toEqual([
      { role: "assistant", content: "prev" },
      { role: "user", content: "hi" },
    ]);
    // interactive (default) keeps the model's own effort
    expect(params.output_config).toBeUndefined();
  });

  it("uses low effort for background lanes on models that support it", async () => {
    mockCreate.mockResolvedValue(reply("ok"));
    const provider = createClaudeProvider("k", "claude-haiku-5-5");
    for (const priority of ["live", "backfill", "auto"] as const) {
      await provider.complete({ systemPrompt: "s", userContent: "u", priority });
    }
    for (const [params] of mockCreate.mock.calls) expect(params.output_config).toEqual({ effort: "low" });
  });

  it("never sends effort to models that reject it", async () => {
    mockCreate.mockResolvedValue(reply("ok"));
    const provider = createClaudeProvider("k", "claude-haiku-4-5-20251001");
    await provider.complete({ systemPrompt: "s", userContent: "u", priority: "live" });
    expect(mockCreate.mock.calls[0][0].output_config).toBeUndefined();
  });

  it("reports total tokens, cache included, to the rate limiter", async () => {
    mockCreate.mockResolvedValue(reply("ok"));
    const onUsage = vi.fn();
    await createClaudeProvider("k", "claude-haiku-5-5").complete({ systemPrompt: "s", userContent: "u", onUsage });
    expect(onUsage).toHaveBeenCalledWith(1020);
  });

  it("throws on an empty answer instead of returning ''", async () => {
    const provider = createClaudeProvider("k", "claude-haiku-5-5");
    mockCreate.mockResolvedValue({ content: [{ type: "thinking", thinking: "" }], stop_reason: "max_tokens", usage });
    await expect(provider.complete({ systemPrompt: "s", userContent: "u" })).rejects.toThrow(/ran out of tokens/);
    mockCreate.mockResolvedValue({
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber" },
      usage,
    });
    await expect(provider.complete({ systemPrompt: "s", userContent: "u" })).rejects.toThrow(/declined.*cyber/);
  });

  it("testConnection uses a short timeout without retries", async () => {
    mockCreate.mockResolvedValue(reply("hi"));
    expect(await createClaudeProvider("k", "claude-haiku-5-5").testConnection()).toBe(true);
    expect(mockCreate.mock.calls[0][1]).toEqual({ timeout: 30_000, maxRetries: 0 });
    mockCreate.mockRejectedValue(new Error("401"));
    expect(await createClaudeProvider("k", "claude-haiku-5-5").testConnection()).toBe(false);
  });

  it("supportsEffort knows which generations accept it", () => {
    for (const m of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-4-6", "claude-opus-5-5", "claude-opus-4-5", "claude-fable-5-2"]) {
      expect(supportsEffort(m)).toBe(true);
    }
    for (const m of ["claude-haiku-4-5-20251001", "claude-sonnet-4-5", "claude-3-5-haiku-latest", "claude-opus-4-1-20250805"]) {
      expect(supportsEffort(m)).toBe(false);
    }
  });
});
