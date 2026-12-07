import type { AiProviderClient } from "../types";
import { MISTRAL_BASE_URL } from "../modelCatalog";
import { createGatewayProviderFactory } from "./openAiGateway";

/**
 * Mistral La Plateforme (https://console.mistral.ai) — OpenAI-compatible chat
 * completions. The free Experiment plan (phone verification, data used for
 * training) allows about 1 request/second per model: RPM_CAPS in the provider
 * manager keeps Melo below it and a 429 still pauses the background lanes.
 * Requests go through the Tauri HTTP fetch like every gateway in `openAiGateway`.
 */
export { MISTRAL_BASE_URL };

const gateway = createGatewayProviderFactory({ name: "Mistral", baseURL: MISTRAL_BASE_URL });

export function createMistralProvider(apiKey: string, model: string): AiProviderClient {
  return gateway.create(apiKey, model);
}

export function clearMistralProvider(): void {
  gateway.clear();
}
