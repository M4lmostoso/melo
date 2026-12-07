import type { AiProviderClient } from "../types";
import { REQUESTY_BASE_URL } from "../modelCatalog";
import { createGatewayProviderFactory } from "./openAiGateway";

/**
 * Requesty (https://requesty.ai) — OpenAI-compatible LLM router, model ids
 * `provider/model`. The free tier needs no card and serves the zero-priced
 * models only, 200 requests/day and 20/min across ALL of them combined: the
 * provider manager caps Melo below the per-minute limit (RPM_CAPS); the daily
 * one surfaces as a 429 and pauses the background lanes. Paid models draw on a
 * prepaid balance and answer 402 once it is empty.
 * Requests go through the Tauri HTTP fetch like every gateway in `openAiGateway`.
 */
export { REQUESTY_BASE_URL };

const gateway = createGatewayProviderFactory({ name: "Requesty", baseURL: REQUESTY_BASE_URL });

export function createRequestyProvider(apiKey: string, model: string): AiProviderClient {
  return gateway.create(apiKey, model);
}

export function clearRequestyProvider(): void {
  gateway.clear();
}
