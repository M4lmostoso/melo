import { describe, it, expect, beforeEach, vi } from "vitest";

const mockCreate = vi.fn();

vi.mock("openai", () => {
  const MockOpenAI = vi.fn(function () {
    return { chat: { completions: { create: mockCreate } } };
  });
  return { default: MockOpenAI };
});

const { tauriFetch } = vi.hoisted(() => ({ tauriFetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: tauriFetch }));

import OpenAI from "openai";
import { createRequestyProvider, clearRequestyProvider, REQUESTY_BASE_URL } from "./requestyProvider";

describe("requestyProvider", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearRequestyProvider();
  });

  it("targets Requesty through the Tauri HTTP fetch", () => {
    createRequestyProvider("rq_key", "nvidia/nemotron-3.5-lightning-30b-a3b");
    expect(REQUESTY_BASE_URL).toBe("https://router.requesty.ai/v1");
    expect(OpenAI).toHaveBeenCalledWith({
      apiKey: "rq_key",
      baseURL: REQUESTY_BASE_URL,
      dangerouslyAllowBrowser: true,
      fetch: tauriFetch,
      timeout: 120_000,
      maxRetries: 1,
    });
  });

  it("sends system, history and user messages and strips <think> blocks", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "<think>hm</think> ciao" } }] });
    const provider = createRequestyProvider("k", "nvidia/nemotron-3.5-lightning-30b-a3b");

    const out = await provider.complete({
      systemPrompt: "sys",
      userContent: "hello",
      conversationHistory: [{ role: "assistant", content: "prev" }],
    });

    expect(out).toBe("ciao");
    expect(mockCreate).toHaveBeenCalledWith({
      model: "nvidia/nemotron-3.5-lightning-30b-a3b",
      max_tokens: 8192,
      messages: [
        { role: "system", content: "sys" },
        { role: "assistant", content: "prev" },
        { role: "user", content: "hello" },
      ],
    });
  });

  it("reuses one client per key and rebuilds it when the key changes", () => {
    createRequestyProvider("a", "m");
    createRequestyProvider("a", "m2");
    expect(OpenAI).toHaveBeenCalledTimes(1);
    createRequestyProvider("b", "m");
    expect(OpenAI).toHaveBeenCalledTimes(2);
  });

  it("testConnection gives up after 30 s without retrying (a queued request must not spin forever)", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "hi" } }] });
    expect(await createRequestyProvider("k", "nvidia/nemotron-3.5-lightning-30b-a3b").testConnection()).toBe(true);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ max_tokens: 16 }), {
      timeout: 30_000,
      maxRetries: 0,
    });
  });

  it("reports the real token usage so the limiter's token cap counts it", async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: "ok" } }], usage: { total_tokens: 3479 } });
    const onUsage = vi.fn();
    await createRequestyProvider("k", "nvidia/nemotron-3.5-lightning-30b-a3b").complete({ systemPrompt: "s", userContent: "u", onUsage });
    expect(onUsage).toHaveBeenCalledWith(3479);
  });

  it("testConnection reports failure instead of throwing", async () => {
    mockCreate.mockRejectedValue(new Error("401"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await createRequestyProvider("bad", "nvidia/nemotron-3.5-lightning-30b-a3b").testConnection()).toBe(false);
  });
});
