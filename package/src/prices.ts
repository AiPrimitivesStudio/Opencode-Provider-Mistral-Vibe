// Official Mistral API prices in USD per 1M tokens (mistral.ai/pricing, models.dev provider "mistral").
// Vibe bills the workspace balance / abo credits at exactly these rates, so OpenCode must
// report real costs against the 255 EUR contingency instead of an empty cost list.

export interface ApiPrice {
  input: number
  output: number
  cache: { read: number; write: number }
}

export const API_PRICES: Record<string, ApiPrice> = {
  "mistral-large-4-0": { input: 0.7, output: 2.1, cache: { read: 0.07, write: 0 } },
  "mistral-medium-latest": { input: 1.5, output: 7.5, cache: { read: 0.15, write: 0 } },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cache: { read: 0.14, write: 0 } },
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } },
  "zai-glm-5-3-flash-vibe-free": { input: 0, output: 0, cache: { read: 0, write: 0 } },
}
