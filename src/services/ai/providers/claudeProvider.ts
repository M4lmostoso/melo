import Anthropic from "@anthropic-ai/sdk";
import type { AiProviderClient, AiCompletionRequest } from "../types";
import { createProviderFactory } from "../providerFactory";

/**
 * Output budget. From the 4.6 generation on, Claude thinks before answering by
 * default (Opus 5.5, Sonnet 5.5 and Haiku 5.5 cannot turn it off) and the
 * thinking counts against max_tokens: the old 1024 is the budget that made the
 * free Nemotrons answer empty on every urgency call. 16K stays under the SDK's
 * non-streaming time limit and is only billed for what is actually generated.
 */
export const CLAUDE_MAX_TOKENS = 16_000;

/**
 * The SDK defaults to 10 minutes × 3 attempts. A completion gets 2 minutes and
 * one retry, Test connection 30 s and none (same limits as openAiGateway).
 */
const COMPLETION_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 30_000;

/**
 * Models that accept `output_config.effort`: Opus 4.5+, Sonnet 4.6+, Haiku 5.5+,
 * Fable/Mythos. Haiku 4.5 and Sonnet 4.5 answer 400 to it.
 */
export function supportsEffort(model: string): boolean {
  return /claude-(opus-4-[5-9]|opus-[5-9]|sonnet-4-[6-9]|sonnet-[5-9]|haiku-[5-9]|fable|mythos)/.test(model);
}

/**
 * Background work (urgency, categorisation, labels, phishing, auto summaries) is
 * classification: `low` effort costs a fraction of the thinking tokens with no
 * loss there. Clicks keep the model's own default.
 */
function effortFor(req: AiCompletionRequest): "low" | undefined {
  return req.priority && req.priority !== "interactive" ? "low" : undefined;
}

const factory = createProviderFactory(
  (apiKey) =>
    new Anthropic({
      apiKey,
      dangerouslyAllowBrowser: true,
      timeout: COMPLETION_TIMEOUT_MS,
      maxRetries: 1,
    }),
);

export function createClaudeProvider(apiKey: string, model: string): AiProviderClient {
  const client = factory.getClient(apiKey);

  return {
    async complete(req: AiCompletionRequest): Promise<string> {
      const history = (req.conversationHistory ?? []).map((m) => ({
        role: m.role as "user" | "assistant",
        content: m.content,
      }));
      const effort = supportsEffort(model) ? effortFor(req) : undefined;

      const response = await client.messages.create({
        model,
        max_tokens: req.maxTokens ?? CLAUDE_MAX_TOKENS,
        // The system prompt (soul.md + the task's instructions) is the same on every
        // call of a kind: cached, later reads cost a tenth. Below the model's minimum
        // cacheable length the API simply does not cache — no error, no surcharge.
        ...(req.systemPrompt
          ? { system: [{ type: "text" as const, text: req.systemPrompt, cache_control: { type: "ephemeral" as const } }] }
          : {}),
        ...(effort ? { output_config: { effort } } : {}),
        messages: [...history, { role: "user", content: req.userContent }],
      });

      const u = response.usage;
      req.onUsage?.(
        u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + u.output_tokens,
      );

      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("")
        .trim();
      if (!text) {
        // An empty answer is a failure, not "nothing to say": urgency would read it
        // as "not urgent" and the composer would wipe the draft.
        const why =
          response.stop_reason === "max_tokens"
            ? "ran out of tokens while thinking"
            : response.stop_reason === "refusal"
              ? `declined the request (${response.stop_details?.category ?? "no category"})`
              : "returned no answer";
        throw new Error(`Claude: model ${model} ${why} (stop_reason: ${response.stop_reason ?? "none"})`);
      }
      return text;
    },

    async testConnection(): Promise<boolean> {
      try {
        // Reaching the model is the test: a reply cut short by thinking still counts.
        await client.messages.create(
          { model, max_tokens: 16, messages: [{ role: "user", content: "Say hi" }] },
          { timeout: TEST_TIMEOUT_MS, maxRetries: 0 },
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function clearClaudeProvider(): void {
  factory.clear();
}
