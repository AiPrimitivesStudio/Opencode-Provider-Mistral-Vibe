import assert from "node:assert/strict"
import { test } from "node:test"
import { homedir } from "node:os"
import { join } from "node:path"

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
const { USAGE_LIMIT_PROBE_MS } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")

// The pin and its gate line are DERIVED from the runtime (never a second stale
// hardcode): a pin move cannot leave the display assertions behind again.
const PIN = REQUIRED_VIBE_VERSION
const GATE = `${PIN.split(".").slice(0, 2).join(".")}.x`

const NOW = Date.parse("2026-12-03T15:00:00.000Z")

const HEADER_STATUS =
  "opencode-mistral-vibe status: the command first runs the same budget refresh and usage-snapshot publish the refresh command runs (a zero-completion plan read, never a completion), then renders the snapshot sections from the plugin's in-memory state; the health sections run the zero-spend probes."
const HEADER_REFRESH =
  "opencode-mistral-vibe refresh: the refresh ran on demand; the summary below is the state after it."
const HEADER_MODELS =
  "opencode-mistral-vibe models: the per-account lists below come from the plugin's in-memory catalogs."
const FOOTER_REMOVED =
  "The auto route (the auto/ model namespace inside the single mistral-vibe provider, present with 2+ accounts)"
// The message's new last line: the diagnostics log's stat render (the static
// auto-route paragraph is gone from the status message - it was documentation,
// not status data).
const LOG_TAIL = "present, 1234 bytes (cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)"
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
  assert.ok(
    !message.includes(FOOTER_REMOVED),
    "no static auto-route paragraph rides the status message (it is documentation, not status data)",
  )
  assert.ok(message.endsWith(LOG_TAIL), "the diagnostics log's stat line closes the message")
})

// (1b) the identity email on the account head line: the budget event's
// display identity (recorded plugin-side by the fetch wrapper) rides BESIDE
// the account name; absent identity (an API-key account has no ID token)
// keeps the name-only shape and a failed usage read renders no email - the
// identity name never renders, nothing is invented.
test("the account head line carries the identity email when the usage record has one; absent or unreadable keeps the name-only shape", async () => {
  const withEmail = buildStatusMessage(
    await collectStatus(
      deps({
        usage: () => ({
          percentRemaining: 80.25,
          remaining: 240.578356304,
          identity: { email: "anchor@example.invalid", name: "Anchor Green" },
          fetchedAt: NOW - 60_000,
        }),
      }),
    ),
  )
  assert.ok(
    withEmail.includes('Account "Mistral Vibe" (mistral-vibe) [anchor@example.invalid]: connected'),
    `the head line carries the recorded identity email beside the account name, got:\n${withEmail}`,
  )
  assert.ok(!withEmail.includes("Anchor Green"), "the identity NAME never renders (the email is the identity line)")
  const withoutIdentity = buildStatusMessage(await collectStatus(deps({ usage: () => ({ percentRemaining: 80.25 }) })))
  assert.ok(
    withoutIdentity.includes('Account "Mistral Vibe" (mistral-vibe): connected'),
    "an account without an identity keeps the exact name-only head line",
  )
  assert.ok(!withoutIdentity.includes("@"), "no email is invented without a recorded identity")
  const failedRead = buildStatusMessage(
    await collectStatus(
      deps({
        usage: () => {
          throw new Error("usage store exploded")
        },
      }),
    ),
  )
  assert.ok(
    failedRead.includes('Account "Mistral Vibe" (mistral-vibe): connected'),
    "a failed usage read renders the name-only head line (its real cause renders in the budget line)",
  )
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

// (2b) the last-failure diagnosability line: the failure count names its last
// real cause, carried by the plugin-local usage record's lastError (which
// survives successful fetches); a count with no recorded cause (a reload wiped
// the plugin-local store) renders alone, and a failed usage read renders its
// real cause - never masked, never invented.
test("the budget line names the LAST failure cause beside the failure count; a missing cause renders the count alone, a failed read its real cause", async () => {
  const withCause = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ budget: { remaining: 3, fetchedAt: NOW - 60_000, currency: "EUR" }, budgetFailures: 2 }),
        usage: (id) => (id === "mistral-vibe" ? { lastError: { message: "quota exceeded", status: 402 } } : undefined),
      }),
    ),
  )
  assert.ok(
    withCause.includes(
      "  Budget: 3 EUR remaining; 2 failed fetches so far (last failure: quota exceeded (status 402))",
    ),
    `the count names the last real cause beside it, got:\n${withCause}`,
  )
  const plainCause = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ budget: { remaining: 3, fetchedAt: NOW - 60_000, currency: "EUR" }, budgetFailures: 1 }),
        usage: () => ({ lastError: { message: "socket hang up" } }),
      }),
    ),
  )
  assert.ok(
    plainCause.includes("  Budget: 3 EUR remaining; 1 failed fetches so far (last failure: socket hang up)"),
    "a cause without a status renders its message alone",
  )
  const noCause = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ budget: { remaining: 3, fetchedAt: NOW - 60_000, currency: "EUR" }, budgetFailures: 1 }),
        usage: () => undefined,
      }),
    ),
  )
  assert.ok(
    noCause.includes("  Budget: 3 EUR remaining; 1 failed fetches so far"),
    "the count renders alone when no cause was recorded (nothing invented)",
  )
  assert.ok(!noCause.includes("last failure"), "no last-failure clause without a recorded cause")
  const failedRead = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ budget: { remaining: 3, fetchedAt: NOW - 60_000, currency: "EUR" }, budgetFailures: 1 }),
        usage: () => {
          throw new Error("usage store exploded")
        },
      }),
    ),
  )
  assert.ok(
    failedRead.includes(
      "  Budget: 3 EUR remaining; 1 failed fetches so far (last failure: unknown (real cause: usage store exploded))",
    ),
    `a failed usage read renders its real cause inline, got:\n${failedRead}`,
  )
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

// (3b) the usage-limit lines (the design's three concrete outputs, byte-exact)
test("usage limit lines: limited with the real cause and probe cadence, none, and a failed state read with its real cause", async () => {
  // The design's concrete instance: observed 2026-12-23T20:31:07.000Z, the
  // hourly probe due in 41m 13s, 2 probes so far (the clock is fixed so the
  // probe duration renders exactly like the design's example).
  const OBSERVED = Date.parse("2026-12-23T20:31:07.000Z")
  const PROBE_AT = OBSERVED + USAGE_LIMIT_PROBE_MS
  const LIMITED_NOW = PROBE_AT - (41 * 60 + 13) * 1000
  const limited = buildStatusMessage(
    await collectStatus(
      deps({
        now: () => LIMITED_NOW,
        autoState: () =>
          autoWith({
            usageLimited: {
              message: "Vibe budget exhausted. Wait for your included usage to reset.",
              status: 402,
              at: OBSERVED,
              nextProbeAt: PROBE_AT,
              probes: 2,
            },
          }),
      }),
    ),
  )
  assert.ok(
    limited.includes(
      "  Usage limit: limited since 2026-12-23T20:31:07.000Z (real cause: Vibe budget exhausted. Wait for your included usage to reset. (status 402)); hourly probe in 41m 13s (2 probes so far)",
    ),
    `the limited line carries the API's own sentence verbatim, its status, the observation time and the probe cadence, got:\n${limited}`,
  )
  const budgetAt = limited.indexOf("  Budget:")
  const usageAt = limited.indexOf("  Usage limit:")
  const cooldownAt = limited.indexOf("  429 cooldown:")
  assert.ok(
    budgetAt > -1 && usageAt > budgetAt && cooldownAt > usageAt,
    "the Usage limit line sits between the Budget line and the 429 cooldown line",
  )
  const none = buildStatusMessage(await collectStatus(deps()))
  assert.ok(none.includes("  Usage limit: none"), "an account without the state renders the plain none line")
  assert.ok(!none.includes("limited since"), "the none line never suggests a limit: the state is absent, not unknown")
  const failed = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () => {
          throw new Error("auto store exploded")
        },
      }),
    ),
  )
  assert.ok(
    failed.includes("  Usage limit: unknown (real cause: auto store exploded)"),
    `a failed state read renders its real cause inline, got:\n${failed}`,
  )
})

// (3c) the budget windows segment (the payload's per-window figures, names verbatim)
test("the budget windows segment: per-window usage and resets render with verbatim names; the legacy shape renders exactly as today", async () => {
  const windows = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 256.02,
              fetchedAt: NOW - 60_000,
              resetAt: NOW + 52 * 3600 * 1000,
              currency: "USD",
              windows: [
                {
                  name: "month",
                  amount: 300,
                  used: 43.9795371,
                  usage_percentage: 14.6598457,
                  resets_at: "2026-12-05T19:00:00.000Z",
                },
                { name: "week", amount: 100, usage_percentage: 61.2, resets_at: "2026-12-03T20:12:00.000Z" },
              ],
            },
            budgetFailures: 1,
          }),
      }),
    ),
  )
  assert.ok(
    windows.includes(
      "  Budget: 256.02 USD remaining, resets in 2d 4h; windows: month 14.66% used (resets in 2d 4h), week 61.20% used (resets in 5h 12m); 1 failed fetches so far",
    ),
    `the windows segment renders after the reset and before the failure count, names verbatim, got:\n${windows}`,
  )
  // A window without resets_at (or with one already in the past) renders
  // without the resets part: nothing is invented, nothing is dropped.
  const partial = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 256.02,
              fetchedAt: NOW - 60_000,
              currency: "USD",
              windows: [
                { name: "day", amount: 10, usage_percentage: 3 },
                { name: "month", amount: 300, usage_percentage: 14.6598457, resets_at: "2026-12-01T00:00:00.000Z" },
              ],
            },
          }),
      }),
    ),
  )
  assert.ok(
    partial.includes("windows: day 3.00% used, month 14.66% used"),
    `a window without a future reset renders its figures only, got:\n${partial}`,
  )
  // The legacy shape (no windows stored) and an empty windows array render
  // exactly as today: no windows segment anywhere.
  const legacy = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ budget: { remaining: 12.5, fetchedAt: NOW - 60_000, resetAt: NOW + 3_900_000, currency: "EUR" } }),
      }),
    ),
  )
  assert.ok(legacy.includes("  Budget: 12.5 EUR remaining, resets in 1h 5m"))
  assert.ok(!legacy.includes("windows:"), "the legacy shape never renders a windows segment")
  const emptyWindows = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({ budget: { remaining: 12.5, fetchedAt: NOW - 60_000, currency: "EUR", windows: [] } }),
      }),
    ),
  )
  assert.ok(!emptyWindows.includes("windows:"), "an empty windows array renders no windows segment")
})

// (3d) the windows dedup: the payload's top-level figures commonly mirror the
// month window (identical usage_percentage and reset instant), and a mirroring
// window adds no information - the top-level budget already rendered those
// figures once. Only windows that add information render; the top-level budget
// ALWAYS renders.
test("the budget windows segment drops a window mirroring the top-level figures; a distinct window still renders", async () => {
  const RESET = NOW + 709 * 3600 * 1000 + 28 * 60 * 1000
  const figures = { percentRemaining: 80.25, remaining: 240.578356304, resetAt: RESET, fetchedAt: NOW - 60_000 }
  const mirror = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 240.578356304,
              fetchedAt: NOW - 60_000,
              resetAt: RESET,
              windows: [{ name: "month", amount: 300, usage_percentage: 19.75, resets_at: RESET }],
            },
          }),
        usage: () => figures,
      }),
    ),
  )
  assert.ok(
    mirror.includes("  Budget: 240.578356304 remaining (currency not recorded), resets in"),
    `the top-level budget always renders its figures, got:\n${mirror}`,
  )
  assert.ok(
    !mirror.includes("windows:") && !mirror.includes("% used"),
    "a window mirroring the top-level figures renders nowhere (the figures appear once, never twice)",
  )
  const withDistinct = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 240.578356304,
              fetchedAt: NOW - 60_000,
              resetAt: RESET,
              windows: [
                { name: "month", amount: 300, usage_percentage: 19.75, resets_at: RESET },
                { name: "week", amount: 100, usage_percentage: 61.2, resets_at: NOW + 5 * 3600 * 1000 },
              ],
            },
          }),
        usage: () => figures,
      }),
    ),
  )
  assert.ok(
    withDistinct.includes("  Budget: 240.578356304 remaining (currency not recorded), resets in"),
    "the top-level budget always renders its figures",
  )
  assert.ok(
    withDistinct.includes("; windows: week 61.20% used (resets in 5h 0m)"),
    `the mirroring month drops while the distinct week window renders, got:\n${withDistinct}`,
  )
  assert.ok(!withDistinct.includes("month 19.75% used"), "the mirroring month window never renders")
})

// (3e) the reset duration's days form: a delta above 24 hours renders days
// plus hours (the minutes drop when days render); within 24 hours the exact
// hours+minutes form stays. Applies to every reset duration in the status
// (the Budget line's resets-in and the windows segment).
test("reset durations above 24 hours render days plus hours; within 24 hours the hours+minutes form stays", async () => {
  const days = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 256.02,
              fetchedAt: NOW - 60_000,
              resetAt: NOW + (14 * 24 + 12) * 3600 * 1000 + 58 * 60 * 1000,
              currency: "USD",
              windows: [
                {
                  name: "week",
                  amount: 100,
                  usage_percentage: 61.2,
                  resets_at: NOW + (2 * 24 + 11) * 3600 * 1000 + 58 * 60 * 1000,
                },
              ],
            },
          }),
      }),
    ),
  )
  assert.ok(
    days.includes("  Budget: 256.02 USD remaining, resets in 14d 12h"),
    `a 348h 58m delta renders as 14d 12h (days first, remainder hours, minutes dropped), got:\n${days}`,
  )
  assert.ok(
    days.includes("week 61.20% used (resets in 2d 11h)"),
    "the windows segment renders the same days+hours form above 24 hours",
  )
  const within = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 12.5,
              fetchedAt: NOW - 60_000,
              resetAt: NOW + (19 * 3600 + 3 * 60) * 1000,
              currency: "EUR",
            },
          }),
      }),
    ),
  )
  assert.ok(
    within.includes("  Budget: 12.5 EUR remaining, resets in 19h 3m"),
    "a 19h 3m delta keeps the hours+minutes form",
  )
  const exactDay = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 12.5,
              fetchedAt: NOW - 60_000,
              resetAt: NOW + 24 * 3600 * 1000,
              currency: "EUR",
            },
          }),
      }),
    ),
  )
  assert.ok(
    exactDay.includes("  Budget: 12.5 EUR remaining, resets in 24h 0m"),
    "exactly 24 hours is not ABOVE 24 hours: the hours+minutes form stays",
  )
})

// (3f) the null window amount: the API reports no amount for a window, so the
// window line renders its name, percent and reset with NO money figure - the
// existing omission convention, never an invented amount and never a sentinel
// string standing in for one.
test("a null-amount window renders its percent and reset with no money figure or sentinel", async () => {
  const message = buildStatusMessage(
    await collectStatus(
      deps({
        autoState: () =>
          autoWith({
            budget: {
              remaining: 256.02,
              fetchedAt: NOW - 60_000,
              resetAt: NOW + 52 * 3600 * 1000,
              currency: "USD",
              windows: [
                { name: "month", amount: 300, usage_percentage: 14.6598457, resets_at: "2026-12-05T19:00:00.000Z" },
                { name: "week", amount: null, usage_percentage: 61.2, resets_at: "2026-12-03T20:12:00.000Z" },
              ],
            },
          }),
      }),
    ),
  )
  assert.ok(
    message.includes(
      "  Budget: 256.02 USD remaining, resets in 2d 4h; windows: month 14.66% used (resets in 2d 4h), week 61.20% used (resets in 5h 12m)",
    ),
    `the null-amount window renders its name, percent and reset exactly like any window, got:\n${message}`,
  )
  // The window lines never carry a money figure for the null amount: no
  // invented number, no sentinel string (null/None/NaN/N-A) anywhere in them.
  const segment = message.split("windows: ")[1]?.split(";")[0] ?? ""
  assert.ok(
    !/\$|USD|null|None|NaN|N\/A/.test(segment),
    `the window lines render no money figure and no sentinel for a null amount, got: ${segment}`,
  )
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
    "Paths (the dynamic ones",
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
  ]
  let position = -1
  for (const needle of order) {
    const next = message.indexOf(needle, position + 1)
    assert.ok(next > position, `"${needle}" must follow the previous section, got:\n${message}`)
    position = next
  }
  // The diagnostics log's stat line is the LAST line: the static auto-route
  // paragraph never follows it (removed as documentation, not status data).
  assert.ok(!message.includes(FOOTER_REMOVED), "no static auto-route paragraph rides the status message")
  assert.ok(message.endsWith(LOG_TAIL), "the diagnostics log's stat line closes the message")
})

// (5c) the Paths section: the consolidated view of the DYNAMIC paths (the
// ones that move with the machine, the install and the account set),
// replacing the removed static auto-route paragraph - the interpreter, the
// managed runtime, each account's credential store and per-account session
// home, and the diagnostics log pointer. Only dynamic paths: never static
// documentation text.
test("the Paths section renders the dynamic paths: interpreter, managed runtime, per-account stores and session homes, the diagnostics log", async () => {
  const data = await collectStatus(
    deps({ accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe"), namedAccount("Alpha", "alpha")] }),
  )
  const message = buildStatusMessage(data)
  assert.ok(
    message.includes(
      "Paths (the dynamic ones - they move with the machine, the install and the account set):\n" +
        "  interpreter: C:/runtime/Scripts/python.exe\n" +
        `  managed runtime: C:/managed/${PIN}/Scripts/python.exe\n` +
        "  Mistral Vibe (mistral-vibe): credential store C:/vibe/file_keyring.mistral-vibe.json, " +
        `session home ${join(homedir(), ".vibe", "accounts", "mistral-vibe")}\n` +
        `  Alpha (mistral-vibe-alpha): credential store C:/vibe/file_keyring.alpha.json, ` +
        `session home ${join(homedir(), ".vibe", "accounts", "alpha")}\n` +
        `  diagnostics log: ${LOG_POINTERS.path}`,
    ),
    `the Paths section consolidates every dynamic path, one line each, got:\n${message}`,
  )
  // The failure and absence variants render their real causes (never masked)
  // and honest absence, mirroring the Runtime line's discipline.
  const failedInterpreter = buildStatusMessage(
    await collectStatus(
      deps({
        accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe")],
        python: async () => {
          throw new Error("no python anywhere")
        },
        managed: () => undefined,
      }),
    ),
  )
  assert.ok(
    failedInterpreter.includes("  interpreter: unknown (real cause: no python anywhere)"),
    "an unresolvable interpreter renders its real cause in the Paths section",
  )
  assert.ok(failedInterpreter.includes("  managed runtime: absent"), "no managed runtime renders absent")
  const failedAccounts = buildStatusMessage(
    await collectStatus(
      deps({
        accounts: async () => {
          throw new Error("accounts exploded")
        },
      }),
    ),
  )
  assert.ok(
    failedAccounts.includes("  accounts: unavailable (real cause: accounts exploded)"),
    "a failed accounts read renders its real cause in the Paths section",
  )
})

// (6) the refresh summary
test("the refresh summary: the post-refresh state, a failed budget with its real cause, and the no-auto ran-line stating the always-on fetch", async () => {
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
  const noAuto = buildRefreshMessage(await collectRefresh(deps({ auto: () => undefined, autoState: () => autoWith() })))
  assert.ok(
    noAuto.includes("Budget refresh: ran (the same fetch the 5-minute cadence uses for every account)."),
    "the no-auto line states the always-on fetch",
  )
  assert.ok(noAuto.includes("budget: unknown (no budget was fetched yet)"))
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

// (6b) the refresh summary's usage-limit branch (FIRST, after the catalog segment)
test("the refresh summary renders the usage-limit state first: a fresh budget figure must not mask the newer limited state", async () => {
  // The design's concrete instance (probe-in rendered through the existing
  // formatDuration at a fixed clock): observed 2026-12-23T20:31:07.000Z,
  // the hourly probe due in 41m 13s.
  const OBSERVED = Date.parse("2026-12-23T20:31:07.000Z")
  const PROBE_AT = OBSERVED + USAGE_LIMIT_PROBE_MS
  const LIMITED_NOW = PROBE_AT - (41 * 60 + 13) * 1000
  const limited = buildRefreshMessage(
    await collectRefresh(
      deps({
        now: () => LIMITED_NOW,
        autoState: () =>
          autoWith({
            budget: { remaining: 256.02, fetchedAt: LIMITED_NOW - 60_000, currency: "USD" },
            usageLimited: {
              message: "Vibe budget exhausted. Wait for your included usage to reset.",
              status: 402,
              at: OBSERVED,
              nextProbeAt: PROBE_AT,
              probes: 2,
            },
          }),
      }),
    ),
  )
  assert.ok(
    limited.includes(
      'Account "Mistral Vibe" (mistral-vibe): catalog cache, 2/3 models authenticated, usage limit: limited (real cause: Vibe budget exhausted. Wait for your included usage to reset. (status 402), hourly probe in 41m 13s)',
    ),
    `the limited branch renders after the catalog segment with the API's own sentence verbatim, got:\n${limited}`,
  )
  assert.ok(
    !limited.includes("budget: 256.02"),
    "the limited branch is FIRST: the fresh budget figure must not mask the newer limited state",
  )
  const unlimited = buildRefreshMessage(await collectRefresh(deps()))
  assert.ok(
    unlimited.includes("budget: 12.5 EUR remaining"),
    "an account without the state keeps the exact budget rendering",
  )
  assert.ok(!unlimited.includes("usage limit: limited"), "no limited rendering without the state")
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
  assert.ok(
    !stringThrow.includes(FOOTER_REMOVED),
    "the static auto-route paragraph is gone (removed as documentation, not status data)",
  )
  assert.ok(stringThrow.endsWith(LOG_TAIL), "the failure never truncates the message")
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
  assert.ok(failed.endsWith(LOG_TAIL), "the failure never truncates the message")
  assert.ok(
    !failed.includes(FOOTER_REMOVED),
    "the static auto-route paragraph is gone (removed as documentation, not status data)",
  )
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
