import assert from "node:assert/strict"
import { test } from "node:test"

// The status, refresh-summary and models builders (plan-visibility-commands.md T1):
// every test runs offline through injected deps - no real state, no spawns, no
// fetches. The seam restore test pins that _setStatusDeps(undefined) gives the
// production defaults back.
const {
  collectStatus,
  buildStatusMessage,
  collectRefresh,
  buildRefreshMessage,
  collectModels,
  buildModelsMessage,
  _setStatusDeps,
} = await import("../src/status.ts")
const { recordCatalogPrices, _resetPrices } = await import("../src/prices.ts")
const { LOG_POINTERS } = await import("../src/report.ts")
const { REQUIRED_VIBE_VERSION } = await import("@aiprimitivesstudio/mistral-vibe-runtime/runtime")

// The pin and its gate line are DERIVED from the runtime (never a second stale
// hardcode): a pin move cannot leave the display assertions behind again.
const PIN = REQUIRED_VIBE_VERSION
const GATE = `${PIN.split(".").slice(0, 2).join(".")}.x`

const NOW = Date.parse("2026-12-03T15:00:00.000Z")

const HEADER_STATUS =
  "opencode-mistral-vibe status: the snapshot sections below read only the plugin's in-memory state; the health sections run the zero-spend probes (never a completion) - nothing else was probed or fetched."
const HEADER_REFRESH =
  "opencode-mistral-vibe refresh: the refresh ran on demand; the summary below is the state after it."
const HEADER_MODELS =
  "opencode-mistral-vibe models: the per-account lists below come from the plugin's in-memory catalogs."
const FOOTER_STATUS =
  "The auto route (the auto/ model namespace inside the single mistral-vibe provider, present with 2+ accounts) reads exactly these inputs - connection, authenticated models, budget, 429 cooldowns - to pick the account that serves each request."
const FOOTER_MODELS =
  "/opencode-mistral-vibe:refresh fetches fresh catalogs; the auto route's union (the auto/ model namespace, present with 2+ accounts) spans exactly these per-account lists, authenticated entries only."
const NO_PRICE = "no price entry yet (a blank cost in OpenCode means the same - never free usage)"

// A valid stored-catalog shape (what ctx.storage.get("catalog:<id>") returns).
// Model entries are [id, authenticated] or [id, authenticated, livePrice].
const catalogRaw = (source, models) => ({
  type: "catalog",
  version: "3.1.3",
  ...(source === undefined ? {} : { source }),
  models: models.map(([id, authenticated, price]) => ({
    id,
    name: id,
    context: 5,
    output: 5,
    images: false,
    efforts: [],
    authenticated,
    ...(price === undefined ? {} : { price }),
  })),
})

// A seam price snapshot standing in for the bridge-fetched live prices.
const SEAM_PRICES = {
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cache: { read: 0.14, write: 0 } },
}

const THREE = [
  ["zai-glm-5-3-flash", true],
  ["mistral-large-4-0", false],
  ["zai-glm-5-3", true],
]

const autoWith = (overrides = {}) => ({
  budget: undefined,
  budgetError: undefined,
  budgetFailures: 0,
  cooldownUntil: 0,
  rateLimitCount: 0,
  rateLimitWindowStart: 0,
  ...overrides,
})

// ALL-NAMED fixtures: every account carries its own namespace and its own
// credential store; there is no main flag anywhere. The id mirrors the
// runtime's accountId rule (an already-prefixed slug is not double-prefixed).
const namedAccount = (name, slug, overrides = {}) => ({
  name,
  id: slug.startsWith("mistral-vibe") ? slug : `mistral-vibe-${slug}`,
  namespace: slug,
  credentials: `C:/vibe/file_keyring.${slug}.json`,
  ...overrides,
})

const deps = (overrides = {}) => ({
  accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe")],
  catalog: async () => catalogRaw("cache", THREE),
  connection: async () => ({ id: "cred_test" }),
  autoState: () =>
    autoWith({ budget: { remaining: 12.5, fetchedAt: NOW - 60_000, resetAt: NOW + 3_900_000, currency: "EUR" } }),
  auto: () => ({ namespace: "auto" }),
  python: async () => "C:/runtime/Scripts/python.exe",
  managed: () => `C:/managed/${PIN}/Scripts/python.exe`,
  prices: () => SEAM_PRICES,
  now: () => NOW,
  probeVersion: async () => PIN,
  store: async () => ({ state: "exists-readable" }),
  backend: async () => ({ ok: true }),
  bridge: async () => ({ catalog: catalogRaw("cache", THREE) }),
  log: async () => ({ exists: true, size: 1234 }),
  ...overrides,
})

// (1) every account line
test("every account line: connected with counts, not connected, and a failed connection read with its real cause", async () => {
  const data = await collectStatus(
    deps({
      accounts: async () => [
        namedAccount("Mistral Vibe", "mistral-vibe"),
        namedAccount("Alpha", "alpha"),
        namedAccount("Broken", "broken"),
      ],
      connection: async (id) => {
        if (id === "mistral-vibe-alpha") return undefined
        if (id === "mistral-vibe-broken") throw new Error("integration read failed")
        return { id: "cred_test" }
      },
    }),
  )
  const message = buildStatusMessage(data)
  assert.ok(message.startsWith(HEADER_STATUS), `the header opens the message, got:\n${message}`)
  assert.ok(message.includes('Account "Mistral Vibe" (mistral-vibe): connected'))
  assert.ok(message.includes("  Models: 2/3 authenticated"))
  assert.ok(message.includes('Account "Alpha" (mistral-vibe-alpha): not connected'))
  assert.ok(
    message.includes(
      'Account "Broken" (mistral-vibe-broken): connection status unavailable (real cause: integration read failed)',
    ),
    "a failed connection read renders its real cause inline",
  )
  assert.ok(
    !message.includes(", main"),
    "no account renders a ', main' label - every account renders uniformly by name",
  )
  assert.ok(message.endsWith(FOOTER_STATUS), "the auto-provider footer closes the message")
})

// (2) budget lines
test("budget lines: known with currency and resets-in, known with a failure count, unknown with the recorded cause, unknown with nothing recorded", async () => {
  const variants = [
    {
      label: "known with currency and resets-in",
      auto: autoWith({
        budget: { remaining: 12.5, fetchedAt: NOW - 60_000, resetAt: NOW + 3_900_000, currency: "EUR" },
      }),
      line: "  Budget: 12.5 EUR remaining, resets in 1h 5m",
    },
    {
      label: "known without currency",
      auto: autoWith({ budget: { remaining: 7.25, fetchedAt: NOW - 60_000 } }),
      line: "  Budget: 7.25 remaining (currency not recorded)",
    },
    {
      label: "known with a failure count",
      auto: autoWith({ budget: { remaining: 3, fetchedAt: NOW - 60_000, currency: "EUR" }, budgetFailures: 2 }),
      line: "  Budget: 3 EUR remaining; 2 failed fetches so far",
    },
    {
      label: "unknown with a status-bearing cause",
      auto: autoWith({ budgetError: { message: "quota exceeded", status: 402, at: NOW }, budgetFailures: 1 }),
      line: "  Budget: unknown (real cause: quota exceeded (status 402))",
    },
    {
      label: "unknown with a plain cause",
      auto: autoWith({ budgetError: { message: "boom", at: NOW } }),
      line: "  Budget: unknown (real cause: boom)",
    },
    {
      label: "unknown with nothing recorded",
      auto: autoWith(),
      line: "  Budget: unknown (no budget was fetched yet)",
    },
  ]
  for (const variant of variants) {
    const message = buildStatusMessage(await collectStatus(deps({ autoState: () => variant.auto })))
    assert.ok(message.includes(variant.line), `${variant.label}: expected "${variant.line}" in:\n${message}`)
  }
})

// (3) cooldown lines
test("cooldown lines: cooling until T with the rolling count, expired with a count, and no recent 429s", async () => {
  const cooling = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ cooldownUntil: NOW + 150_000, rateLimitCount: 3, rateLimitWindowStart: NOW - 60_000 }),
      }),
    ),
  )
  assert.ok(
    cooling.includes(
      "  429 cooldown: cooling until 2026-12-03T15:02:30.000Z (in 2m 30s), 3 429s in the rolling 10-minute window",
    ),
  )
  const secondsOnly = buildStatusMessage(
    await collectStatus(deps({ autoState: () => autoWith({ cooldownUntil: NOW + 45_000, rateLimitCount: 1 }) })),
  )
  assert.ok(
    secondsOnly.includes(
      "  429 cooldown: cooling until 2026-12-03T15:00:45.000Z (in 45s), 1 429s in the rolling 10-minute window",
    ),
  )
  const expired = buildStatusMessage(
    await collectStatus(deps({ autoState: () => autoWith({ cooldownUntil: NOW - 1_000, rateLimitCount: 2 }) })),
  )
  assert.ok(expired.includes("  429 cooldown: none active, 2 429s in the rolling 10-minute window"))
  const quiet = buildStatusMessage(await collectStatus(deps({ autoState: () => autoWith() })))
  assert.ok(quiet.includes("  429 cooldown: none active, no recent 429s"))
})

// (4) catalog source lines
test("catalog source lines: remote/cache/local per account, not recorded, and the failure rendering", async () => {
  const message = buildStatusMessage(
    await collectStatus(
      deps({
        accounts: async () => [
          { name: "A", id: "mistral-vibe-a", namespace: "a", credentials: "C:/vibe/file_keyring.a.json" },
          { name: "B", id: "mistral-vibe-b", namespace: "b", credentials: "C:/vibe/file_keyring.b.json" },
          { name: "C", id: "mistral-vibe-c", namespace: "c", credentials: "C:/vibe/file_keyring.c.json" },
          { name: "D", id: "mistral-vibe-d", namespace: "d", credentials: "C:/vibe/file_keyring.d.json" },
          { name: "E", id: "mistral-vibe-e", namespace: "e", credentials: "C:/vibe/file_keyring.e.json" },
        ],
        catalog: async (id) => {
          if (id === "mistral-vibe-a") return catalogRaw("remote", THREE)
          if (id === "mistral-vibe-b") return catalogRaw("cache", THREE)
          if (id === "mistral-vibe-c") return catalogRaw(undefined, THREE)
          if (id === "mistral-vibe-d") return catalogRaw("local", THREE)
          throw new Error("no catalog loaded yet")
        },
      }),
    ),
  )
  assert.ok(message.includes("Catalog sources:"))
  assert.ok(message.includes("A (mistral-vibe-a): remote"))
  assert.ok(message.includes("B (mistral-vibe-b): cache"))
  assert.ok(message.includes("C (mistral-vibe-c): not recorded"))
  assert.ok(message.includes("D (mistral-vibe-d): local"))
  assert.ok(message.includes("E (mistral-vibe-e): unknown (real cause: no catalog loaded yet)"))
  assert.ok(message.includes("  Models: unknown (real cause: no catalog loaded yet)"))
})

// (5) the runtime line
test("the runtime line: resolved interpreter, pinned version, managed present and absent; the resolution failure renders the real error", async () => {
  const present = buildStatusMessage(await collectStatus(deps()))
  assert.ok(
    present.includes(
      `Runtime: interpreter C:/runtime/Scripts/python.exe, pinned mistral-vibe ${PIN}, managed runtime: present (C:/managed/${PIN}/Scripts/python.exe)`,
    ),
  )
  const absent = buildStatusMessage(await collectStatus(deps({ managed: () => undefined })))
  assert.ok(
    absent.includes(
      `Runtime: interpreter C:/runtime/Scripts/python.exe, pinned mistral-vibe ${PIN}, managed runtime: absent`,
    ),
  )
  // The real resolvePython failure wording (the Windows python() failure mode) must surface verbatim.
  const cause = `Mistral Vibe's Python environment was not found. Install with uv tool install mistral-vibe==${PIN}, or set the 'python' option in your opencode.json plugin options.`
  const failed = buildStatusMessage(
    await collectStatus(
      deps({
        python: async () => {
          throw new Error(cause)
        },
        managed: () => undefined,
      }),
    ),
  )
  assert.ok(
    failed.includes(
      `Runtime: interpreter unknown (real cause: ${cause}), pinned mistral-vibe ${PIN}, managed runtime: absent`,
    ),
    `the resolution failure must render inline, got:\n${failed}`,
  )
})

// (5b) the health sections - the probes the doctor command used to run alone,
// now rendered by the merged status message (zero-spend, never a completion).
test("the health sections follow the runtime line in the fixed probe order, every probe from the seam", async () => {
  const message = buildStatusMessage(await collectStatus(deps()))
  const order = [
    HEADER_STATUS,
    "Accounts:",
    "Catalog sources:",
    "Runtime: interpreter C:/runtime/Scripts/python.exe",
    "Version gate:",
    `mistral-vibe version: ${PIN} (compatible with the pinned ${GATE} gate)`,
    "Credential stores (existence and JSON readability only - the content is never read or shown):",
    `Mistral Vibe (mistral-vibe): store C:/vibe/file_keyring.mistral-vibe.json exists-readable`,
    "Keyring backend (module import only - no store is opened):",
    "vibe_file_keyring under C:/runtime/Scripts/python.exe: loadable",
    "Bridge probes (one zero-spend probe request per account - never a completion):",
    "Mistral Vibe (mistral-vibe): probe ok: catalog cache, 2/3 models authenticated",
    "Diagnostics log (stat only - the content is never read):",
    `${LOG_POINTERS.path}: present, 1234 bytes (cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)`,
    FOOTER_STATUS,
  ]
  let position = -1
  for (const needle of order) {
    const next = message.indexOf(needle, position + 1)
    assert.ok(next > position, `"${needle}" must follow the previous section, got:\n${message}`)
    position = next
  }
})

// (6) the refresh summary
test("the refresh summary: the post-refresh state, a failed budget with its real cause, and the no-auto skip with its reason", async () => {
  const refreshed = buildRefreshMessage(await collectRefresh(deps()))
  assert.ok(refreshed.startsWith(HEADER_REFRESH), `the header opens the summary, got:\n${refreshed}`)
  assert.ok(
    refreshed.includes(
      'Account "Mistral Vibe" (mistral-vibe): catalog cache, 2/3 models authenticated, budget: 12.5 EUR remaining',
    ),
  )
  assert.ok(refreshed.includes("Budget refresh: ran (the same fetch the 5-minute auto cadence uses)."))
  const failedBudget = buildRefreshMessage(
    await collectRefresh(
      deps({ autoState: () => autoWith({ budgetError: { message: "quota exceeded", status: 402, at: NOW } }) }),
    ),
  )
  assert.ok(failedBudget.includes("budget: fetch failed (real cause: quota exceeded (status 402))"))
  const skipped = buildRefreshMessage(
    await collectRefresh(deps({ auto: () => undefined, autoState: () => autoWith() })),
  )
  assert.ok(
    skipped.includes(
      "Budget refresh: skipped - no auto route is configured (2+ accounts derive it; budgets are only fetched for its account ranking).",
    ),
    "the skip note states its reason",
  )
  assert.ok(skipped.includes("budget: unknown (no budget was fetched yet)"))
  const noCurrency = buildRefreshMessage(
    await collectRefresh(deps({ autoState: () => autoWith({ budget: { remaining: 7.25, fetchedAt: NOW } }) })),
  )
  assert.ok(noCurrency.includes("budget: 7.25 remaining (currency not recorded)"))
  const failedCatalog = buildRefreshMessage(
    await collectRefresh(
      deps({
        catalog: async () => {
          throw new Error("catalog read exploded")
        },
      }),
    ),
  )
  assert.ok(failedCatalog.includes("catalog: unknown (real cause: catalog read exploded)"))
})

// (7) the models sections
test("the models sections: per-account heads, cost lines from the live price snapshot, the free-tier zero, the no-price-entry honesty line, authenticated states, the refresh footer", async () => {
  const message = buildModelsMessage(
    await collectModels(
      deps({
        accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe"), namedAccount("Alpha", "alpha")],
        catalog: async (id) =>
          id === "mistral-vibe"
            ? catalogRaw("remote", [
                ["zai-glm-5-3-flash", true],
                ["mystery-model", true],
                ["zai-glm-5-3-flash-vibe-free", true],
              ])
            : catalogRaw("local", [["zai-glm-5-3", false]]),
      }),
    ),
  )
  assert.ok(message.startsWith(HEADER_MODELS), `the header opens the message, got:\n${message}`)
  assert.ok(message.includes('Account "Mistral Vibe" (mistral-vibe):'))
  assert.ok(
    message.includes(
      "zai-glm-5-3-flash: authenticated, input 0.15 / output 0.5 / cache read 0.03 / cache write 0 USD per 1M tokens",
    ),
  )
  assert.ok(message.includes(`mystery-model: authenticated, ${NO_PRICE}`))
  assert.ok(
    message.includes(
      "zai-glm-5-3-flash-vibe-free: authenticated, input 0 / output 0 / cache read 0 / cache write 0 USD per 1M tokens",
    ),
    "the named free tier renders its explicit zero even without a fetched price",
  )
  assert.ok(message.includes('Account "Alpha" (mistral-vibe-alpha):'))
  assert.ok(
    message.includes(
      "zai-glm-5-3: not authenticated, input 1.4 / output 4.4 / cache read 0.14 / cache write 0 USD per 1M tokens",
    ),
  )
  assert.ok(message.endsWith(FOOTER_MODELS), "the refresh-and-union footer closes the message")
})

// (8) never-mask rendering
test("never-mask: a string throw, a parse failure, a missing catalog and a prices failure all render inline with the message still assembled", async () => {
  const stringThrow = buildStatusMessage(
    await collectStatus(
      deps({
        connection: async () => {
          throw "plain string failure"
        },
      }),
    ),
  )
  assert.ok(stringThrow.includes("connection status unavailable (real cause: plain string failure)"))
  assert.ok(stringThrow.endsWith(FOOTER_STATUS), "the failure never truncates the message")
  const parseFail = buildStatusMessage(await collectStatus(deps({ catalog: async () => ({ nonsense: true }) })))
  assert.ok(parseFail.includes("  Models: unknown (real cause: the stored catalog did not parse: "))
  const noCatalog = buildStatusMessage(await collectStatus(deps({ catalog: async () => undefined })))
  assert.ok(noCatalog.includes("  Models: unknown (real cause: no catalog loaded yet)"))
  const pricesFail = buildModelsMessage(
    await collectModels(
      deps({
        prices: () => {
          throw new Error("prices exploded")
        },
      }),
    ),
  )
  assert.ok(pricesFail.includes("zai-glm-5-3-flash: authenticated, cost: unknown (real cause: prices exploded)"))
  assert.ok(pricesFail.endsWith(FOOTER_MODELS), "the failure never truncates the message")
  const managedFail = buildStatusMessage(
    await collectStatus(
      deps({
        managed: () => {
          throw new Error("managed exploded")
        },
      }),
    ),
  )
  assert.ok(
    managedFail.includes(
      `Runtime: interpreter C:/runtime/Scripts/python.exe, pinned mistral-vibe ${PIN}, managed runtime: unknown (real cause: managed exploded)`,
    ),
  )
})

// (9) accounts-read failure and empty list
test("an accounts-read failure and an empty account list render honestly in the status message", async () => {
  const failed = buildStatusMessage(
    await collectStatus(
      deps({
        accounts: async () => {
          throw new Error("accounts exploded")
        },
      }),
    ),
  )
  assert.ok(failed.startsWith(HEADER_STATUS), "the message is still assembled around the failure")
  assert.ok(failed.includes("Accounts: unavailable (real cause: accounts exploded)"))
  assert.ok(failed.includes("Catalog sources: unavailable (real cause: accounts exploded)"))
  assert.ok(failed.endsWith(FOOTER_STATUS))
  const empty = buildStatusMessage(await collectStatus(deps({ accounts: async () => [] })))
  assert.ok(
    empty.includes("Accounts: 0 accounts configured - add one with /opencode-mistral-vibe:accounts add <name>"),
    `the zero-accounts state renders the clear empty-state line with the add pointer, got:\n${empty}`,
  )
  assert.ok(empty.includes("Catalog sources: none (0 accounts configured)"))
  assert.ok(!empty.includes("no accounts are configured"), "the vague zero-state wording is gone from status")
  const emptyModels = buildModelsMessage(await collectModels(deps({ accounts: async () => [] })))
  assert.ok(
    emptyModels.includes("Accounts: 0 accounts configured - add one with /opencode-mistral-vibe:accounts add <name>"),
  )
  const failedModels = buildModelsMessage(
    await collectModels(
      deps({
        accounts: async () => {
          throw new Error("accounts exploded")
        },
      }),
    ),
  )
  assert.ok(failedModels.includes("Accounts: unavailable (real cause: accounts exploded)"))
  assert.ok(failedModels.endsWith(FOOTER_MODELS), "the failure never truncates the message")
})

// (10) the seam restore
test("_setStatusDeps(undefined) restores the production defaults; an explicit deps reader wins over the seam", async () => {
  _setStatusDeps({
    accounts: async () => [namedAccount("Seamed", "seamed")],
    catalog: async () => catalogRaw("cache", THREE),
    connection: async () => ({ id: "cred_seam" }),
    autoState: () => autoWith({ budget: { remaining: 9, fetchedAt: NOW, currency: "EUR" } }),
    auto: () => ({ namespace: "auto" }),
    python: async () => "C:/seam/python.exe",
    managed: () => undefined,
    store: async () => ({ state: "exists-readable" }),
    prices: () => ({ "seam-model": { input: 1, output: 2, cache: { read: 0.1, write: 0 } } }),
    now: () => NOW,
  })
  const seeded = buildStatusMessage(await collectStatus({}))
  assert.ok(seeded.includes('Account "Seamed" (mistral-vibe-seamed): connected'), "the seam feed drives the message")
  assert.ok(seeded.includes("interpreter C:/seam/python.exe"), "the seam python reader drives the runtime line")
  // (f) the seam's account carries its own concrete store path; the status's
  // store section renders exactly that path (no fallback, no main anywhere).
  assert.ok(
    seeded.includes("Seamed (mistral-vibe-seamed): store C:/vibe/file_keyring.seamed.json exists-readable"),
    `the store section reads the account's own credentials, got:\n${seeded}`,
  )
  assert.ok(!seeded.includes(", main"), "no store section renders a ', main' label")
  const explicit = buildStatusMessage(await collectStatus(deps()))
  assert.ok(!explicit.includes("Seamed"), "the seam must not leak into an explicit-deps collect")
  _setStatusDeps(undefined)
  const production = await collectStatus({})
  assert.equal(production.accounts.ok, false, "without the wiring the account reader's real cause renders inline")
  assert.ok(production.accounts.cause.includes("supplied by the command wiring"))
  assert.ok(production.accounts.cause.includes("config.accounts"))
  // The production prices default is the live price store (bridge-fetched,
  // seeded from catalogs via recordCatalogPrices) - never a static table.
  _resetPrices()
  recordCatalogPrices(
    catalogRaw("remote", [
      ["zai-glm-5-3-flash", true, { input: 0.15, output: 0.5, cache_read: 0.03 }],
      ["zai-glm-5-3-flash-vibe-free", true],
      ["mistral-large-4-0", false],
    ]),
  )
  const productionModels = buildModelsMessage(
    await collectModels({
      accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe")],
      catalog: async () =>
        catalogRaw("remote", [
          ["zai-glm-5-3-flash", true],
          ["zai-glm-5-3-flash-vibe-free", true],
          ["mistral-large-4-0", false],
        ]),
    }),
  )
  assert.ok(
    productionModels.includes(
      "zai-glm-5-3-flash: authenticated, input 0.15 / output 0.5 / cache read 0.03 / cache write 0 USD per 1M tokens",
    ),
    "the production prices default renders prices recorded from the fetched catalog",
  )
  assert.ok(
    productionModels.includes(
      "zai-glm-5-3-flash-vibe-free: authenticated, input 0 / output 0 / cache read 0 / cache write 0 USD per 1M tokens",
    ),
    "the named free tier renders zero without any stored price",
  )
  assert.ok(
    productionModels.includes(`mistral-large-4-0: not authenticated, ${NO_PRICE}`),
    "a model with no fetched price renders the honesty line from the empty store",
  )
  _resetPrices()
  const productionRefresh = await collectRefresh({})
  assert.equal(productionRefresh.auto.ok, false, "without the wiring the auto reader's real cause renders inline")
  assert.ok(productionRefresh.auto.cause.includes("supplied by the command wiring"))
  const partial = await collectStatus({
    accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe")],
  })
  assert.equal(partial.accounts.ok, true)
  const first = partial.accounts.value[0]
  assert.equal(first.connected.ok, false, "the connection default names the wiring it needs")
  assert.match(first.connected.cause, /ctx\.integration\.connection\.active/)
  assert.equal(first.catalog.ok, false, "the catalog default names the wiring it needs")
  assert.match(first.catalog.cause, /catalogs map/)
  assert.equal(partial.runtime.python.ok, false, "the interpreter default names the wiring it needs")
  assert.match(partial.runtime.python.cause, /resolvePython/)
  assert.equal(partial.runtime.managed.ok, false, "the managed-runtime default names the wiring it needs")
  assert.match(partial.runtime.managed.cause, /managedRuntime\(runtimeBase\(\)\)/)
})

// (11) the all-named source guards: the main concept is gone from status.ts -
// no originalStorePath fallback (every store probe reads account.credentials)
// and no main field, copy or ", main" label anywhere.
test("all-named source guards: status.ts carries no originalStorePath and no main special case", async () => {
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const source = readFileSync(fileURLToPath(new URL("../src/status.ts", import.meta.url)), "utf8")
  assert.ok(
    !source.includes("originalStorePath"),
    "status.ts must not import or use originalStorePath - every account probes its own credentials",
  )
  assert.ok(
    !/\bmain\b/.test(source),
    "status.ts must carry no main special case (no field, no copy, no ', main' label)",
  )
})
