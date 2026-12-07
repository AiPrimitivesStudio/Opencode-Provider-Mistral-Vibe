import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"

// The live price store (src/prices.ts): prices come ONLY from catalog events
// the bridge filled with freshly fetched public prices. These tests pin the
// store semantics, the named free-tier convention, and - structurally - that
// no static per-model price table can creep back into the source.
const { recordCatalogPrices, priceFor, priceTable, resolvePrice, FREE_PRICE, _resetPrices } =
  await import("../src/prices.ts")

const catalogWith = (models) => ({ type: "catalog", version: "3.1.3", models })
const model = (id, price) => ({
  id,
  name: id,
  context: 1,
  output: 1,
  images: false,
  efforts: [],
  authenticated: true,
  ...(price === undefined ? {} : { price }),
})

test("the store records catalog-carried prices and a model without one stays undefined", () => {
  _resetPrices()
  recordCatalogPrices(
    catalogWith([model("mistral-large-4-0", { input: 0.7, output: 2.1, cache_read: 0.07 }), model("unpriced-model")]),
  )
  assert.deepEqual(priceFor("mistral-large-4-0"), { input: 0.7, output: 2.1, cache: { read: 0.07, write: 0 } })
  assert.equal(priceFor("unpriced-model"), undefined, "no fetched price must never resolve to a made-up number")
  assert.deepEqual(priceTable(), { "mistral-large-4-0": { input: 0.7, output: 2.1, cache: { read: 0.07, write: 0 } } })
  _resetPrices()
})

test("a later refresh keeps last-good prices for models the new fetch does not price", () => {
  _resetPrices()
  recordCatalogPrices(catalogWith([model("mistral-large-4-0", { input: 0.7, output: 2.1, cache_read: 0.07 })]))
  recordCatalogPrices(catalogWith([model("zai-glm-5-3", { input: 1.4, output: 4.4, cache_read: 0.14 })]))
  assert.equal(priceFor("mistral-large-4-0")?.input, 0.7, "last-good survives a refresh that dropped the model")
  assert.equal(priceFor("zai-glm-5-3")?.input, 1.4)
  _resetPrices()
})

test("cache_write defaults to 0 when the price list omits it", () => {
  _resetPrices()
  recordCatalogPrices(catalogWith([model("m", { input: 1, output: 2 })]))
  assert.deepEqual(priceFor("m"), { input: 1, output: 2, cache: { read: 0, write: 0 } })
  _resetPrices()
})

test("the -vibe-free naming convention resolves to an explicit zero price", () => {
  _resetPrices()
  assert.deepEqual(priceFor("zai-glm-5-3-flash-vibe-free"), FREE_PRICE)
  assert.deepEqual(priceFor("zai-glm-5-3-flash-vibe-free"), { input: 0, output: 0, cache: { read: 0, write: 0 } })
  assert.equal(priceFor("zai-glm-5-3-flash"), undefined, "a normal model never inherits the free zero")
  _resetPrices()
})

test("resolvePrice applies the free-tier convention on top of a snapshot table", () => {
  const table = { "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } } }
  assert.equal(resolvePrice(table, "zai-glm-5-3-flash")?.input, 0.15)
  assert.deepEqual(resolvePrice(table, "x-vibe-free"), FREE_PRICE)
  assert.equal(resolvePrice(table, "mystery"), undefined)
})

test("a catalog-carried price for a -vibe-free id is never stored; the name wins over the paid alias price", () => {
  _resetPrices()
  recordCatalogPrices(catalogWith([model("x-vibe-free", { input: 0.15, output: 0.5 })]))
  assert.deepEqual(priceFor("x-vibe-free"), FREE_PRICE, "the free tier resolves to zero even if a price arrived")
  assert.equal(priceTable()["x-vibe-free"], undefined, "no paid price is stored under a free-tier id")
  _resetPrices()
})

test("no static price table: src/prices.ts contains no hardcoded model ids or price literals", () => {
  const source = readFileSync(new URL("../src/prices.ts", import.meta.url), "utf8")
  assert.ok(
    !/"(mistral|ministral|magistral|zai|glm|deepseek|codestral|voxtral)[^"]*"\s*:/.test(source),
    "a model-id key must never appear as a literal in prices.ts - prices arrive via catalog events only",
  )
  // The only permitted zero is the named free-tier constant.
  const zeroBlocks = source.match(/input:\s*0/g) ?? []
  assert.ok(zeroBlocks.length <= 1, `exactly the FREE_PRICE constant may hardcode zeros, got ${zeroBlocks.length}`)
})
