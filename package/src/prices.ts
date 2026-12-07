import type { Catalog } from "@aiprimitivesstudio/mistral-vibe-runtime/protocol"

// Live per-model prices in USD per 1M tokens. There is deliberately NO static
// price table here: the bridge fetches the public Mistral price list on every
// catalog probe and attaches each model's price to the catalog event. This
// module only keeps the last fetched values, so a failed fetch leaves the
// last-good prices in place. A model with no fetched price resolves to
// undefined and the surfaces render the honest "no price entry" line - a
// blank cost in OpenCode never means free usage.

export interface ApiPrice {
  input: number
  output: number
  cache: { read: number; write: number }
}

// The Vibe plan's free tier is named, not priced: a "-vibe-free" model costs
// nothing and the public price list does not list it. This is a naming
// convention, not a price table - it cannot drift with the published prices.
const FREE_SUFFIX = "-vibe-free"
export const FREE_PRICE: ApiPrice = { input: 0, output: 0, cache: { read: 0, write: 0 } }

const store = new Map<string, ApiPrice>()

const toApiPrice = (price: { input: number; output: number; cache_read?: number; cache_write?: number }): ApiPrice => ({
  input: price.input,
  output: price.output,
  cache: { read: price.cache_read ?? 0, write: price.cache_write ?? 0 },
})

/**
 * Records the prices a freshly fetched catalog carries. Models without a
 * price entry keep their last-good one (a failed live fetch must not blank
 * known prices); nothing is ever removed.
 */
export const recordCatalogPrices = (catalog: Catalog): void => {
  for (const model of catalog.models)
    // The named free tier never stores a price: the name wins over any
    // (alias-matched) paid entry, so the free model always resolves to zero.
    if (model.price && !model.id.endsWith(FREE_SUFFIX)) store.set(model.id, toApiPrice(model.price))
}

/** The live price for a model, or undefined when none was ever fetched. */
export const priceFor = (modelId: string): ApiPrice | undefined =>
  modelId.endsWith(FREE_SUFFIX) ? FREE_PRICE : store.get(modelId)

/**
 * Resolves a price against a snapshot table (the status seam passes one), with
 * the free-tier convention applied on top - so a "-vibe-free" model shows its
 * explicit zero even when the snapshot has no entry for it.
 */
export const resolvePrice = (table: Record<string, ApiPrice>, modelId: string): ApiPrice | undefined =>
  modelId.endsWith(FREE_SUFFIX) ? FREE_PRICE : table[modelId]

/** A read-only snapshot of every recorded price (the models command's default source). */
export const priceTable = (): Record<string, ApiPrice> => Object.fromEntries(store)

// Test seam: wipe the store between tests. Production never calls this.
export const _resetPrices = (): void => {
  store.clear()
}
