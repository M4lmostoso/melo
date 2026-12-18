import type { AiProviderClient } from "../types";
import { NVIDIA_BASE_URL } from "../modelCatalog";
import { createGatewayProviderFactory } from "./openAiGateway";

/**
 * NVIDIA NIM API catalog (https://build.nvidia.com) — OpenAI-compatible chat
 * completions at integrate.api.nvidia.com, key `nvapi-…`. Hosted models are free
 * on the developer tier and rate-limited per key (~40 requests/min), which the
 * provider manager enforces up-front (RPM_CAPS) instead of waiting for a 429.
 * Like Kilo it answers CORS preflights without Access-Control-Allow-Origin:
 * `openAiGateway` goes through the Tauri HTTP fetch.
 */
export { NVIDIA_BASE_URL };

/**
 * Nemotron's chat template reads `enable_thinking` and `reasoning_budget` (tokens
 * of hidden reasoning before it must answer). Measured 2026-12-18 on a task
 * extraction with nemotron-3.5-super: no cap = 9.6K reasoning tokens, 117 s
 * (and an empty answer at max_tokens 8192); budget 1024 = 16 s; thinking off =
 * 3 s, same tasks and valid JSON. `reasoning_effort: "low"` changed nothing.
 * Budget 0 turns thinking off. Templates that don't know the keys ignore them.
 */
const gateway = createGatewayProviderFactory({
  name: "NVIDIA",
  baseURL: NVIDIA_BASE_URL,
  reasoningBudgetBody: (budget) => ({
    chat_template_kwargs: budget <= 0 ? { enable_thinking: false } : { reasoning_budget: budget },
  }),
});

export function createNvidiaProvider(apiKey: string, model: string): AiProviderClient {
  return gateway.create(apiKey, model);
}

export function clearNvidiaProvider(): void {
  gateway.clear();
}
