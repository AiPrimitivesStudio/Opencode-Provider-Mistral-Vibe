import assert from "node:assert/strict"
import { test } from "node:test"

// The pure usage module (plan-tui-usage-display-02-execution.md E1, design D1
// and D3 slice 1): every figure comes from injected inputs, every clock is
// injected, no bridge is spawned, nothing touches the netbeta. The
// module-local figure store is exercised directly (the seam src/index.ts
// wires in E2). The line renderers' exact wording is pinned here, without any
// JSX (design D2: all display logic lives in this pure module).

const {
  USAGE_RPC,
  UsageSnapshotSchema,
  aggregateLine,
  aggregateRemaining,
  buildUsageSnapshot,
  currencySymbol,
  normalizeCollapsed,
  normalizeVisible,
  sidebarHeaderLine,
  toggleCollapsed,
  toggleVisible,
  daysLabel,
  daysLeft,
  distinctWindows,
  moneyLabel,
  percentLabel,
  percentRemaining,
  recordUsage,
  recordUsageError,
  resetUsageStore,
  seedSnapshot,
  selectedUsage,
  sidebarAccountLine,
  statusLine,
  usageRecord,
} = await import("../src/usage.ts")

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
// One injected clock for every builder and renderer in this suite.
const NOW = Date.parse("2026-12-24T12:00:00.000Z")

test("percentRemaining is 100 minus the payload's usage_percentage, boundaries included", () => {
  assert.equal(percentRemaining(25), 75)
  assert.equal(percentRemaining(0), 100)
  assert.equal(percentRemaining(100), 0)
})

test("percentLabel renders the percent to exactly two decimals; currencySymbol maps the common symbols with the honest ISO fallback", () => {
  // The percent figure always shows exactly two decimal places: 46.24 stays
  // 46.24, an integer gains its decimals, a third-decimal figure rounds.
  assert.equal(percentLabel(46.24), "46.24")
  assert.equal(percentLabel(73), "73.00")
  assert.equal(percentLabel(0), "0.00")
  assert.equal(percentLabel(33.333), "33.33")
  assert.equal(percentLabel(100), "100.00")
  // The common currency symbols replace the ISO codes.
  assert.equal(currencySymbol("USD"), "$")
  assert.equal(currencySymbol("EUR"), "€")
  assert.equal(currencySymbol("GBP"), "£")
  // An unknown currency keeps its ISO code: the honest fallback, never a
  // wrong symbol and never a dropped figure.
  assert.equal(currencySymbol("CHF"), "CHF")
  assert.equal(currencySymbol(""), "")
  // The money figure composes with its currency: the symbol prefixes a known
  // currency, an unknown code trails it exactly as before.
  assert.equal(moneyLabel(250.5, "EUR"), "€250.50")
  assert.equal(moneyLabel(12, "USD"), "$12.00")
  assert.equal(moneyLabel(3.4, "GBP"), "£3.40")
  assert.equal(moneyLabel(250.5, "CHF"), "250.50 CHF")
  assert.equal(moneyLabel(0, "USD"), "$0.00")
})

test("daysLeft/daysLabel accept both reset_at wire forms and pin the renewal-based figure", () => {
  // resetAt as a NUMBER and as a STRING (parsed) both work: the two wire forms.
  const resetAtNumber = NOW + 6.5 * DAY_MS
  const resetAtString = new Date(resetAtNumber).toISOString()
  assert.equal(daysLeft(resetAtNumber, NOW), 6, "a 6.5-day delta floors to 6")
  assert.equal(daysLeft(resetAtString, NOW), 6, "the string wire form parses to the same figure")
  assert.equal(daysLabel(resetAtNumber, NOW), "6d")
  assert.equal(daysLabel(resetAtString, NOW), "6d")
  // A 5-hour delta is less than one day: "today", never a rounded-up "1d".
  const fiveHours = NOW + 5 * HOUR_MS
  assert.equal(daysLeft(fiveHours, NOW), 0)
  assert.equal(daysLabel(fiveHours, NOW), "today")
  // An absent resetAt is an honest omission: no figure, no label, never a guess.
  assert.equal(daysLeft(undefined, NOW), undefined)
  assert.equal(daysLabel(undefined, NOW), "")
  // A past resetAt yields a non-positive figure rendered as "" by the label.
  const past = NOW - DAY_MS
  assert.ok(daysLeft(past, NOW) <= 0, "a past resetAt yields a non-positive figure")
  assert.equal(daysLabel(past, NOW), "")
  // A delta of exactly zero is not "today" (non-positive).
  assert.equal(daysLabel(NOW, NOW), "")
})

test("distinctWindows drops only proven mirrors and keeps every distinct or unprovable window", () => {
  const RESET = NOW + 709 * HOUR_MS
  const month = { name: "month", amount: 300, usage_percentage: 19.75, resets_at: RESET }
  // The mirror: BOTH figures match the top-level (the percent through the
  // percentRemaining round-trip, the reset instant exact) - dropped, because
  // the top-level budget already rendered those figures once.
  assert.deepEqual(distinctWindows([month], { usagePercentage: 100 - 80.25, resetAt: RESET }), [])
  // A non-dyadic percent still mirrors: the round-trip back through
  // percentRemaining differs from the payload's own figure by ~1e-14, far
  // inside the comparison tolerance.
  assert.deepEqual(
    distinctWindows([{ name: "month", amount: 300, usage_percentage: 14.6598457, resets_at: "2026-12-26T00:00:00Z" }], {
      usagePercentage: 14.659845700000005,
      resetAt: Date.parse("2026-12-26T00:00:00Z"),
    }),
    [],
  )
  // The string wire form parses to the same instant as the numeric one.
  assert.deepEqual(
    distinctWindows([{ ...month, resets_at: new Date(RESET).toISOString() }], {
      usagePercentage: 19.75,
      resetAt: RESET,
    }),
    [],
  )
  // Distinct figures keep the window: a different percent, a different reset,
  // a window without resets_at (nothing can be proven), and a resetAt-less
  // top level all render.
  assert.deepEqual(distinctWindows([month], { usagePercentage: 42.5, resetAt: RESET }), [month])
  assert.deepEqual(distinctWindows([month], { usagePercentage: 19.75, resetAt: RESET + 1 }), [month])
  const noReset = { name: "month", amount: 300, usage_percentage: 19.75 }
  assert.deepEqual(distinctWindows([noReset], { usagePercentage: 19.75, resetAt: RESET }), [noReset])
  // Without the top-level comparison figures nothing can be proven a mirror,
  // so every window stays (honest, never a guess).
  assert.deepEqual(distinctWindows([month], {}), [month])
  assert.deepEqual(distinctWindows([month], { resetAt: RESET }), [month])
  assert.deepEqual(distinctWindows([month], { usagePercentage: 19.75 }), [month])
  // Mixed sets: the mirror drops, the distinct sibling stays, order preserved.
  const week = { name: "week", amount: 100, usage_percentage: 61.2, resets_at: RESET + HOUR_MS }
  assert.deepEqual(distinctWindows([month, week], { usagePercentage: 19.75, resetAt: RESET }), [week])
})

test("buildUsageSnapshot builds the view model: figures verbatim, real error causes, merged usageLimited, pending accounts, config order", () => {
  resetUsageStore()
  const accounts = [
    { name: "Beta", id: "mistral-vibe-beta", namespace: "beta" },
    { name: "Test", id: "mistral-vibe-test", namespace: "test" },
    { name: "Spare", id: "mistral-vibe-spare", namespace: "spare" },
    { name: "Pending", id: "mistral-vibe-pending", namespace: "pending" },
  ]
  recordUsage(
    { id: "mistral-vibe-beta" },
    {
      percentRemaining: 73,
      remaining: 250.5,
      currency: "EUR",
      initialBudget: 410,
      identity: { email: "fixture@example.invalid", name: "Fixture Name" },
      resetAt: NOW + 6 * DAY_MS,
      fetchedAt: NOW - 1000,
      windows: [
        {
          name: "month",
          amount: 300,
          usage_percentage: 14.66,
          used: 43.98,
          counts_for: "customer",
          included: true,
          resets_at: "2026-12-26T00:00:00Z",
        },
        { name: "week", amount: 100, usage_percentage: 61.2, resets_at: 1798761600000 },
      ],
    },
  )
  recordUsageError("mistral-vibe-test", Object.assign(new Error("quota exceeded"), { statusCode: 403 }))
  const emptyState = () => ({
    budget: undefined,
    budgetError: undefined,
    budgetFailures: 0,
    cooldownUntil: 0,
    rateLimitCount: 0,
    rateLimitWindowStart: 0,
    usageLimited: undefined,
  })
  const runtimeStates = {
    "mistral-vibe-spare": {
      ...emptyState(),
      usageLimited: {
        message: "Your subscribe plan is usage limited.",
        status: 402,
        at: NOW - 5000,
        nextProbeAt: NOW + HOUR_MS,
        probes: 1,
      },
    },
  }
  const snapshot = buildUsageSnapshot({
    accounts,
    readUsage: usageRecord,
    readRuntimeState: (id) => runtimeStates[id] ?? emptyState(),
    auto: false,
    now: NOW,
  })
  assert.equal(snapshot.auto, false, "auto is stamped")
  assert.equal(snapshot.generatedAt, NOW, "generatedAt is the injected clock")
  assert.deepEqual(
    snapshot.accounts.map((account) => account.id),
    ["mistral-vibe-beta", "mistral-vibe-test", "mistral-vibe-spare", "mistral-vibe-pending"],
    "accounts appear in config order",
  )
  const beta = snapshot.accounts[0]
  assert.equal(beta.name, "Beta")
  assert.equal(beta.namespace, "beta")
  assert.equal(beta.percentRemaining, 73)
  assert.equal(beta.remaining, 250.5)
  assert.equal(beta.currency, "EUR")
  assert.equal(beta.initialBudget, 410, "the allowance figure rides the view model verbatim")
  assert.deepEqual(
    beta.identity,
    { email: "fixture@example.invalid", name: "Fixture Name" },
    "the session's display identity rides the view model verbatim (email and name)",
  )
  assert.equal(beta.resetAt, NOW + 6 * DAY_MS)
  assert.equal(beta.fetchedAt, NOW - 1000)
  assert.equal(beta.daysLeft, 6, "daysLeft is computed at build time from the injected clock")
  // The windows ride verbatim: the wire shape including counts_for/included and
  // resets_at in BOTH wire forms, exactly the fields the runtime type drops.
  assert.deepEqual(beta.windows, [
    {
      name: "month",
      amount: 300,
      usage_percentage: 14.66,
      used: 43.98,
      counts_for: "customer",
      included: true,
      resets_at: "2026-12-26T00:00:00Z",
    },
    { name: "week", amount: 100, usage_percentage: 61.2, resets_at: 1798761600000 },
  ])
  const failed = snapshot.accounts[1]
  // The recorded fetch error renders its real cause (message plus status) verbatim.
  assert.deepEqual(failed.error, { message: "quota exceeded", status: 403 })
  assert.equal(failed.percentRemaining, undefined)
  const limited = snapshot.accounts[2]
  // The runtime's usageLimited merges in with its verbatim message, status and
  // observation time (at -> observedAt).
  assert.deepEqual(limited.usageLimited, {
    message: "Your subscribe plan is usage limited.",
    status: 402,
    observedAt: NOW - 5000,
  })
  // An account with nothing recorded builds as pending: identity only.
  const pending = snapshot.accounts[3]
  assert.equal(pending.name, "Pending")
  assert.equal(pending.percentRemaining, undefined)
  assert.equal(pending.remaining, undefined)
  assert.equal(pending.error, undefined)
  assert.equal(pending.usageLimited, undefined)
})

test("aggregateRemaining groups per currency, sums same-currency remaining, aggregates the percent REMAINING and the closest renewal, and never crosses currencies", () => {
  const accounts = [
    {
      name: "beta",
      id: "mistral-vibe-beta",
      namespace: "beta",
      remaining: 100,
      initialBudget: 400,
      currency: "EUR",
      resetAt: NOW + 6 * DAY_MS,
    },
    {
      name: "test",
      id: "mistral-vibe-test",
      namespace: "test",
      remaining: 50.5,
      currency: "EUR",
      usageLimited: { message: "limited", status: 402, observedAt: NOW },
    },
    {
      name: "other",
      id: "mistral-vibe-other",
      namespace: "other",
      remaining: 30,
      initialBudget: 120,
      currency: "USD",
      resetAt: NOW + 2 * DAY_MS,
    },
    { name: "pending", id: "mistral-vibe-pending", namespace: "pending" },
  ]
  const groups = aggregateRemaining(accounts)
  assert.deepEqual(
    groups.map((group) => group.currency),
    ["EUR", "USD"],
    "mixed currencies produce one group per currency, never a cross-currency sum",
  )
  const eur = groups[0]
  assert.equal(eur.sum, 100, "the usage-limited account contributes zero")
  assert.deepEqual(eur.limited, ["test"], "the usage-limited account is named in its group")
  assert.equal(eur.count, 2, "both EUR accounts belong to the group")
  // The aggregated percent is the REMAINING share: 100 minus the combined
  // used over the combined allowance across the group's accounts with both
  // figures - only "beta" contributes (the limited account is excluded from
  // the sums), so 100 of 400 remaining is 25 percent remaining.
  assert.equal(eur.percentRemaining, 25, "the percent is 100 minus the combined used over the combined allowance")
  assert.equal(eur.closestResetAt, NOW + 6 * DAY_MS, "the group's closest renewal is its only account's resetAt")
  const usd = groups[1]
  assert.equal(usd.sum, 30)
  assert.deepEqual(usd.limited, [])
  assert.equal(usd.count, 1)
  assert.equal(usd.percentRemaining, 25, "30 of 120 remaining is 25 percent remaining (100 minus the 75 used share)")
  assert.equal(usd.closestResetAt, NOW + 2 * DAY_MS)
  // A pending account (no figures) contributes zero and is NOT named as limited.
  assert.ok(!groups.some((group) => group.limited.includes("pending")))
  // A group whose accounts carry no allowance figures derives no percent: the
  // honest omission, never a guessed figure.
  const noAllowance = aggregateRemaining([
    { name: "beta", id: "mistral-vibe-beta", namespace: "beta", remaining: 10, currency: "EUR" },
  ])
  assert.equal(noAllowance[0].percentRemaining, undefined, "without initialBudget there is no aggregated percent")
  assert.equal(noAllowance[0].closestResetAt, undefined, "without resetAt there is no closest renewal")
  // A zero allowance guards the division: no percent, honest omission.
  const zeroAllowance = aggregateRemaining([
    {
      name: "beta",
      id: "mistral-vibe-beta",
      namespace: "beta",
      remaining: 0,
      initialBudget: 0,
      currency: "EUR",
    },
  ])
  assert.equal(zeroAllowance[0].percentRemaining, undefined, "a zero allowance cannot derive a percent")
  // The closest renewal is the MINIMUM resetAt across the group's accounts
  // with one, including the usage-limited ones (a renewal is a renewal).
  const closest = aggregateRemaining([
    {
      name: "beta",
      id: "mistral-vibe-beta",
      namespace: "beta",
      remaining: 10,
      initialBudget: 20,
      currency: "EUR",
      resetAt: NOW + 6 * DAY_MS,
    },
    {
      name: "test",
      id: "mistral-vibe-test",
      namespace: "test",
      currency: "EUR",
      usageLimited: { message: "limited", status: 402, observedAt: NOW },
      resetAt: NOW + 2 * DAY_MS,
    },
  ])
  assert.equal(closest[0].closestResetAt, NOW + 2 * DAY_MS, "the closest renewal wins, limited account included")
})

test("selectedUsage derives the status bar's selection from the model id's leading namespace", () => {
  const snapshot = {
    accounts: [{ name: "Beta", id: "mistral-vibe-beta", namespace: "beta" }],
    auto: true,
    generatedAt: NOW,
  }
  assert.deepEqual(selectedUsage("beta/mistral-large-3", snapshot), {
    kind: "account",
    account: { name: "Beta", id: "mistral-vibe-beta", namespace: "beta" },
  })
  assert.deepEqual(
    selectedUsage("auto/mistral-large-3", snapshot),
    { kind: "auto" },
    "the reserved auto namespace yields the auto kind",
  )
  assert.equal(
    selectedUsage("unknown/mistral-large-3", snapshot),
    undefined,
    "an unknown namespace yields no selection",
  )
  assert.equal(selectedUsage(undefined, snapshot), undefined, "an absent model yields no selection")
})

test("the plugin-local figure store: a later success supersedes a stale error, an error keeps the last good figures, resetUsageStore wipes everything", () => {
  resetUsageStore()
  recordUsageError("mistral-vibe-a", new Error("boom"))
  assert.deepEqual(
    usageRecord("mistral-vibe-a")?.error,
    { message: "boom" },
    "the real cause is recorded, status only when present",
  )
  recordUsage({ id: "mistral-vibe-a" }, { percentRemaining: 40, remaining: 6 })
  const recovered = usageRecord("mistral-vibe-a")
  assert.equal(recovered?.error, undefined, "a later success supersedes a stale error (mirroring recordBudget)")
  assert.equal(recovered?.percentRemaining, 40)
  assert.equal(recovered?.remaining, 6)
  recordUsageError("mistral-vibe-a", Object.assign(new Error("later failure"), { status: 402 }))
  const failed = usageRecord("mistral-vibe-a")
  assert.deepEqual(failed?.error, { message: "later failure", status: 402 })
  assert.equal(
    failed?.percentRemaining,
    40,
    "an error does not erase the last good figures (the renderers prefer the error)",
  )
  assert.equal(usageRecord("mistral-vibe-never"), undefined, "an untouched account has no record")
  resetUsageStore()
  assert.equal(usageRecord("mistral-vibe-a"), undefined, "the reload semantics wipe the store")
})

test("the LAST failure cause survives a successful fetch: lastError records verbatim and outlives the superseding error", () => {
  resetUsageStore()
  recordUsageError("mistral-vibe-a", Object.assign(new Error("quota exceeded"), { statusCode: 403 }))
  // The last failure cause is recorded beside the active error, verbatim.
  assert.deepEqual(
    usageRecord("mistral-vibe-a")?.lastError,
    { message: "quota exceeded", status: 403 },
    "the LAST failure cause is recorded with its real cause, status only when present",
  )
  // ...and SURVIVES the later success that supersedes the active error: the
  // status count line can name the real cause behind "N failed fetches so
  // far" instead of deleting it structurally.
  recordUsage({ id: "mistral-vibe-a" }, { percentRemaining: 40, remaining: 6 })
  const recovered = usageRecord("mistral-vibe-a")
  assert.equal(recovered?.error, undefined, "the active error is still superseded by the success")
  assert.deepEqual(
    recovered?.lastError,
    { message: "quota exceeded", status: 403 },
    "the last failure cause survives the successful fetch (the diagnosability pin)",
  )
  assert.equal(recovered?.percentRemaining, 40, "the fresh figures rule the display as before")
  // A later failure updates the LAST cause too (the last failure, never the first).
  recordUsageError("mistral-vibe-a", Object.assign(new Error("later failure"), { status: 402 }))
  assert.deepEqual(
    usageRecord("mistral-vibe-a")?.lastError,
    { message: "later failure", status: 402 },
    "the last failure cause tracks the LATEST failure",
  )
  // A plain non-status failure records its message alone.
  recordUsageError("mistral-vibe-a", "socket hang up")
  assert.deepEqual(
    usageRecord("mistral-vibe-a")?.lastError,
    { message: "socket hang up" },
    "a non-Error failure records its real cause verbatim, status omitted",
  )
  // The reload wipe clears it like everything else.
  resetUsageStore()
  assert.equal(usageRecord("mistral-vibe-a"), undefined, "the reload semantics wipe the last cause too")
})

test("USAGE_RPC pins the port: one snapshot method with the empty input and the snapshot output, one updated event; the schema round-trips and rejects malformed", () => {
  assert.equal(USAGE_RPC.id, "opencode.mistral-vibe.usage")
  assert.deepEqual(Object.keys(USAGE_RPC.methods), ["snapshot"])
  assert.deepEqual(USAGE_RPC.methods.snapshot.input.parse({}), {}, "the method input is the empty object schema")
  assert.equal(USAGE_RPC.methods.snapshot.output, UsageSnapshotSchema, "the method output is the snapshot schema")
  assert.deepEqual(Object.keys(USAGE_RPC.events), ["updated"])
  assert.equal(USAGE_RPC.events.updated.schema, UsageSnapshotSchema, "the updated event carries the snapshot schema")
  // The wire contract round-trips a built snapshot, identity and allowance included.
  resetUsageStore()
  recordUsage(
    { id: "mistral-vibe-beta" },
    {
      percentRemaining: 73,
      remaining: 250.5,
      currency: "EUR",
      initialBudget: 410,
      identity: { email: "fixture@example.invalid", name: "Fixture Name" },
      resetAt: NOW + 6 * DAY_MS,
      fetchedAt: NOW,
    },
  )
  const built = buildUsageSnapshot({
    accounts: [{ name: "Beta", id: "mistral-vibe-beta", namespace: "beta" }],
    readUsage: usageRecord,
    readRuntimeState: () => ({
      budget: undefined,
      budgetError: undefined,
      budgetFailures: 0,
      cooldownUntil: 0,
      rateLimitCount: 0,
      rateLimitWindowStart: 0,
      usageLimited: undefined,
    }),
    auto: true,
    now: NOW,
  })
  assert.deepEqual(UsageSnapshotSchema.parse(built), built)
  // Malformed snapshots are rejected at runtime (the wire contract bites).
  assert.equal(UsageSnapshotSchema.safeParse({ accounts: "nope", auto: "yes", generatedAt: null }).success, false)
  assert.equal(
    UsageSnapshotSchema.safeParse({ accounts: [{ name: "beta" }], auto: false, generatedAt: 0 }).success,
    false,
    "an account entry without the identity triple is malformed",
  )
  assert.equal(UsageSnapshotSchema.safeParse({ auto: false, generatedAt: 0 }).success, false, "accounts is required")
  assert.equal(
    UsageSnapshotSchema.safeParse({ accounts: [], auto: 1, generatedAt: 0 }).success,
    false,
    "auto must be a boolean",
  )
  assert.equal(
    UsageSnapshotSchema.safeParse({
      accounts: [{ name: "beta", id: "w", namespace: "beta", identity: "fixture@example.invalid" }],
      auto: false,
      generatedAt: 0,
    }).success,
    false,
    "an identity that is not an object is malformed",
  )
  assert.equal(
    UsageSnapshotSchema.safeParse({
      accounts: [{ name: "beta", id: "w", namespace: "beta", identity: { email: 42 } }],
      auto: false,
      generatedAt: 0,
    }).success,
    false,
    "a non-string identity email is malformed",
  )
  assert.equal(
    UsageSnapshotSchema.safeParse({
      accounts: [{ name: "beta", id: "w", namespace: "beta", initialBudget: "410" }],
      auto: false,
      generatedAt: 0,
    }).success,
    false,
    "a non-number initialBudget is malformed",
  )
})

test("a null window amount is accepted and carried verbatim: the snapshot boundary parses it, the store keeps it, nothing invents a figure", () => {
  // The issue-47 payload shape: a numeric monthly amount beside a weekly
  // window whose amount is null (the API reports no amount for it). The null
  // is accepted and carried explicitly - never invented into a numeric limit,
  // never dropped, never a sentinel string in the figures.
  const month = { name: "month", amount: 300, usage_percentage: 14.66, included: true }
  const week = { name: "week", amount: null, usage_percentage: 61.2, included: true }
  // The RPC snapshot boundary parses the null verbatim (the zod wire contract
  // is the one boundary that would reject it).
  const parsed = UsageSnapshotSchema.parse({
    accounts: [
      { name: "beta", id: "mistral-vibe-beta", namespace: "beta", percentRemaining: 73, windows: [month, week] },
    ],
    auto: false,
    generatedAt: NOW,
  })
  assert.deepEqual(
    parsed.accounts[0].windows,
    [month, week],
    "a null window amount parses at the snapshot boundary and rides verbatim",
  )
  // The plugin-local store keeps it verbatim too (recordUsage -> buildUsageSnapshot).
  resetUsageStore()
  recordUsage({ id: "mistral-vibe-beta" }, { percentRemaining: 73, windows: [month, week] })
  const built = buildUsageSnapshot({
    accounts: [{ name: "Beta", id: "mistral-vibe-beta", namespace: "beta" }],
    readUsage: usageRecord,
    readRuntimeState: () => ({
      budget: undefined,
      budgetError: undefined,
      budgetFailures: 0,
      cooldownUntil: 0,
      rateLimitCount: 0,
      rateLimitWindowStart: 0,
      usageLimited: undefined,
    }),
    auto: false,
    now: NOW,
  })
  assert.deepEqual(
    built.accounts[0].windows,
    [month, week],
    "the built snapshot carries the null amount verbatim, the window never dropped",
  )
  // The dedup carries a null-amount window like any other: it judges on the
  // percent and reset alone, so an unprovable or distinct window stays.
  assert.deepEqual(
    distinctWindows([month, week], { usagePercentage: 42.5, resetAt: NOW }),
    [month, week],
    "the windows dedup never drops a window over its amount",
  )
})

test("seedSnapshot builds the all-pending snapshot the TUI seeds its memory store with", () => {
  const seeded = seedSnapshot({
    accounts: [
      { name: "Beta", id: "mistral-vibe-beta", namespace: "beta" },
      { name: "Test", id: "mistral-vibe-test", namespace: "test" },
    ],
    auto: true,
  })
  assert.equal(seeded.auto, true)
  assert.deepEqual(seeded.accounts, [
    { name: "Beta", id: "mistral-vibe-beta", namespace: "beta" },
    { name: "Test", id: "mistral-vibe-test", namespace: "test" },
  ])
  assert.equal(seeded.generatedAt, 0, "the seed is a placeholder, never a real generation (the first pull replaces it)")
  // Every seeded account renders as pending through the line renderer (the
  // sidebar in its two-line shape; the footer unchanged, one line).
  assert.deepEqual(sidebarAccountLine(seeded.accounts[0], NOW), ["Beta", "budget pending"])
  assert.equal(statusLine(selectedUsage("beta/anything", seeded), seeded, NOW), "Beta: budget pending")
})

test("sidebarAccountLine renders the TWO-LINE shape: the identity line alone, then the figures line with left exactly once at the end", () => {
  // The user's sidebar layout (F8): line 1 is the identity alone (the ACCOUNT
  // NAME plus the ID token's email), line 2 the state or figures - with the
  // word "left" exactly once at the end of the figures line, never repeated
  // per figure ("46.24%, 6d, $171.59 left", the pinned order percent, days,
  // money).
  const identity = { email: "fixture@example.invalid", name: "Fixture Name" }
  // A usage-limited account: the API's verbatim sentence plus its status rides
  // line 2, the real cause inline, never masked.
  assert.deepEqual(
    sidebarAccountLine(
      {
        name: "beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        identity,
        usageLimited: { message: "Your subscribe plan is usage limited.", status: 402, observedAt: NOW },
      },
      NOW,
    ),
    ["beta fixture@example.invalid", "limited - Your subscribe plan is usage limited. (status 402)"],
  )
  // A failed fetch: the real cause message, plus the HTTP status when present.
  assert.deepEqual(
    sidebarAccountLine(
      { name: "beta", id: "mistral-vibe-beta", namespace: "beta", identity, error: { message: "boom", status: 403 } },
      NOW,
    ),
    ["beta fixture@example.invalid", "budget failed - boom (status 403)"],
  )
  // A pending account.
  assert.deepEqual(sidebarAccountLine({ name: "beta", id: "mistral-vibe-beta", namespace: "beta", identity }, NOW), [
    "beta fixture@example.invalid",
    "budget pending",
  ])
  // A fetched account: line 2 is percent, days, remaining - "left" once.
  const figures = { percentRemaining: 73, remaining: 250.5, currency: "EUR", identity }
  assert.deepEqual(
    sidebarAccountLine(
      { name: "beta", id: "mistral-vibe-beta", namespace: "beta", ...figures, resetAt: NOW + 6 * DAY_MS },
      NOW,
    ),
    ["beta fixture@example.invalid", "73.00%, 6d, €250.50 left"],
  )
  assert.deepEqual(
    sidebarAccountLine(
      { name: "beta", id: "mistral-vibe-beta", namespace: "beta", ...figures, resetAt: NOW + 5 * HOUR_MS },
      NOW,
    ),
    ["beta fixture@example.invalid", "73.00%, today, €250.50 left"],
  )
  assert.deepEqual(
    sidebarAccountLine({ name: "beta", id: "mistral-vibe-beta", namespace: "beta", ...figures }, NOW),
    ["beta fixture@example.invalid", "73.00%, €250.50 left"],
    "a payload without reset_at omits the days figure honestly",
  )
  assert.deepEqual(
    sidebarAccountLine(
      {
        name: "beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        identity,
        percentRemaining: 73,
        resetAt: NOW + 6 * DAY_MS,
      },
      NOW,
    ),
    ["beta fixture@example.invalid", "73.00%, 6d left"],
    "without remaining and currency there is no secondary figure",
  )
  // Without an identity (an API-key account has no ID token) the account name
  // is the honest fallback - and without a name claim either, the email alone
  // is the identity (the name never replaces it).
  assert.deepEqual(
    sidebarAccountLine(
      {
        name: "beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        identity: { name: "Fixture Name" },
        percentRemaining: 73,
      },
      NOW,
    ),
    ["beta", "73.00% left"],
    "an identity without an email falls back to the account name (the name never renders as the label)",
  )
  const noIdentity = { percentRemaining: 73, remaining: 250.5, currency: "USD" }
  assert.deepEqual(
    sidebarAccountLine(
      { name: "beta", id: "mistral-vibe-beta", namespace: "beta", ...noIdentity, resetAt: NOW + 6 * DAY_MS },
      NOW,
    ),
    ["beta", "73.00%, 6d, $250.50 left"],
    "no identity: the account name, the two-decimal percent and the dollar symbol",
  )
  // An unknown currency keeps its ISO code (the honest fallback).
  assert.deepEqual(
    sidebarAccountLine(
      {
        name: "beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        percentRemaining: 73,
        remaining: 250.5,
        currency: "CHF",
      },
      NOW,
    ),
    ["beta", "73.00%, 250.50 CHF left"],
    "an unknown currency renders its ISO code, never a wrong symbol",
  )
  // The preference order: an error renders over stale figures, a limited state over an error.
  assert.deepEqual(
    sidebarAccountLine(
      { name: "beta", id: "mistral-vibe-beta", namespace: "beta", percentRemaining: 73, error: { message: "boom" } },
      NOW,
    ),
    ["beta", "budget failed - boom"],
  )
  assert.deepEqual(
    sidebarAccountLine(
      {
        name: "beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        error: { message: "boom" },
        usageLimited: { message: "limited", status: 402, observedAt: NOW },
      },
      NOW,
    ),
    ["beta", "limited - limited (status 402)"],
  )
  // The word "left" appears EXACTLY ONCE on the figures line, at the end -
  // never repeated per figure.
  const rendered = sidebarAccountLine(
    { name: "beta", id: "mistral-vibe-beta", namespace: "beta", ...figures, resetAt: NOW + 6 * DAY_MS },
    NOW,
  )
  assert.equal(rendered[1].split(" left").length - 1, 1, "the word left appears exactly once on the figures line")
})

test("aggregateLine renders the TWO-LINE shape: the auto identity line with the account count, then the figures line in the accounts' shape", () => {
  // The user's sidebar layout (F8): line 1 is "auto" plus the account count
  // (the named limited accounts ride here, beside the count), line 2 the
  // aggregated figures in the SAME shape as the accounts' figures line - the
  // percent REMAINING (100 minus the combined used over the combined
  // allowance, two decimals, NO qualifier: the same left direction as the
  // accounts' lines - the user's F9 reversal of the used form), the closest
  // renewal's days, then the summed remaining - "left" once.
  assert.deepEqual(
    aggregateLine(
      { currency: "EUR", sum: 250.5, limited: [], count: 2, percentRemaining: 57.87, closestResetAt: NOW + 6 * DAY_MS },
      NOW,
    ),
    ["auto, 2 accounts", "57.87%, 6d, €250.50 left"],
  )
  assert.deepEqual(
    aggregateLine(
      {
        currency: "EUR",
        sum: 100,
        limited: ["beta", "test"],
        count: 3,
        percentRemaining: 25,
        closestResetAt: NOW + 5 * 3_600_000,
      },
      NOW,
    ),
    ["auto, 3 accounts (limited: beta, test)", "25.00%, today, €100.00 left"],
  )
  // Without a derivable percent or renewal the figures line omits both honestly.
  assert.deepEqual(
    aggregateLine({ currency: "CHF", sum: 7.5, limited: [], count: 1 }, NOW),
    ["auto, 1 accounts", "7.50 CHF left"],
    "an unknown currency keeps its ISO code and the underivable figures stay omitted",
  )
  // A past renewal renders no days figure (daysLabel's honest omission).
  assert.deepEqual(
    aggregateLine(
      { currency: "EUR", sum: 1, limited: [], count: 1, percentRemaining: 10, closestResetAt: NOW - DAY_MS },
      NOW,
    ),
    ["auto, 1 accounts", "10.00%, €1.00 left"],
  )
  // The word "left" appears EXACTLY ONCE on the figures line, at the end, and
  // the "used" qualifier is GONE everywhere (the F9 reversal).
  const rendered = aggregateLine(
    { currency: "EUR", sum: 250.5, limited: [], count: 2, percentRemaining: 57.87, closestResetAt: NOW + 6 * DAY_MS },
    NOW,
  )
  assert.equal(
    rendered[1].split(" left").length - 1,
    1,
    "the word left appears exactly once on the aggregate figures line",
  )
  assert.equal(
    rendered.join(" ").includes("used"),
    false,
    "the aggregate percent is percent REMAINING with no used qualifier anywhere",
  )
})

test("statusLine renders the selected account, the auto aggregate per currency, and honest absence", () => {
  const snapshot = {
    accounts: [
      {
        name: "beta",
        id: "mistral-vibe-beta",
        namespace: "beta",
        percentRemaining: 73,
        remaining: 250.5,
        currency: "EUR",
        resetAt: NOW + 6 * DAY_MS,
      },
      { name: "test", id: "mistral-vibe-test", namespace: "test" },
    ],
    auto: true,
    generatedAt: NOW,
  }
  // An account selection with figures: the ACCOUNT NAME stays the footer's
  // label (the identity email is the sidebar's line, never the footer's), the
  // percent to two decimals, the days label - no secondary figure in the footer.
  assert.equal(statusLine({ kind: "account", account: snapshot.accounts[0] }, snapshot, NOW), "beta: 73.00% left, 6d")
  assert.equal(statusLine({ kind: "account", account: snapshot.accounts[1] }, snapshot, NOW), "test: budget pending")
  // Even when the account carries an identity, the footer keeps the account name.
  assert.equal(
    statusLine(
      {
        kind: "account",
        account: {
          name: "beta",
          id: "mistral-vibe-beta",
          namespace: "beta",
          identity: { email: "fixture@example.invalid" },
          percentRemaining: 73,
          resetAt: NOW + 6 * DAY_MS,
        },
      },
      snapshot,
      NOW,
    ),
    "beta: 73.00% left, 6d",
    "the footer status line keeps the account name even with an identity present",
  )
  // The same honest error and limited states render inline with their real causes.
  assert.equal(
    statusLine(
      {
        kind: "account",
        account: { name: "beta", id: "mistral-vibe-beta", namespace: "beta", error: { message: "boom" } },
      },
      snapshot,
      NOW,
    ),
    "beta: budget failed - boom",
  )
  assert.equal(
    statusLine(
      {
        kind: "account",
        account: {
          name: "beta",
          id: "mistral-vibe-beta",
          namespace: "beta",
          usageLimited: { message: "limited", status: 402, observedAt: NOW },
        },
      },
      snapshot,
      NOW,
    ),
    "beta: limited - limited (status 402)",
  )
  // An auto selection renders the aggregated remaining per currency group with
  // the currency symbol, the aggregated percent REMAINING (no used qualifier:
  // the same left direction as the account selections) and the closest days
  // label - never a cross-currency sum.
  assert.equal(
    statusLine(
      {
        kind: "auto",
      },
      {
        accounts: [
          {
            ...snapshot.accounts[0],
            initialBudget: 500,
            percentRemaining: 50,
            remaining: 250,
            resetAt: NOW + 6 * DAY_MS,
          },
          {
            name: "other",
            id: "mistral-vibe-other",
            namespace: "other",
            remaining: 30,
            initialBudget: 120,
            currency: "USD",
            resetAt: NOW + 2 * DAY_MS,
          },
        ],
        auto: true,
        generatedAt: NOW,
      },
      NOW,
    ),
    "auto: €250.00 left, 50.00%, 6d; auto: $30.00 left, 25.00%, 2d",
  )
  // No selection renders an empty line (the claim stays registered but draws nothing).
  assert.equal(statusLine(undefined, snapshot, NOW), "")
  // An auto selection with no figures anywhere renders nothing either (honest absence).
  const pending = {
    accounts: [{ name: "beta", id: "mistral-vibe-beta", namespace: "beta" }],
    auto: true,
    generatedAt: NOW,
  }
  assert.equal(statusLine({ kind: "auto" }, pending, NOW), "")
})

test("normalizeCollapsed reads true only for an explicit { collapsed: true }; toggleCollapsed is the negation", () => {
  // The persisted collapse state is a durable-store value read through a
  // normalizer: ONLY the explicit boolean true reads as collapsed - an empty
  // object (a store written by nothing), an undefined field, a plain string and
  // any truthy-but-not-true value all read EXPANDED (the fail-open default,
  // never a crash on an unexpected shape).
  assert.equal(normalizeCollapsed({ collapsed: true }), true)
  assert.equal(normalizeCollapsed({}), false)
  assert.equal(normalizeCollapsed(undefined), false)
  assert.equal(normalizeCollapsed("yes"), false)
  assert.equal(normalizeCollapsed({ collapsed: "yes" }), false)
  assert.equal(normalizeCollapsed({ collapsed: 1 }), false)
  assert.equal(normalizeCollapsed({ collapsed: false }), false)
  // The toggle is exactly the negation of the normalized read: expanded flips
  // to collapsed, collapsed flips back, and any unknown shape reads expanded
  // so its toggle lands on collapsed.
  assert.equal(toggleCollapsed({ collapsed: false }), true)
  assert.equal(toggleCollapsed({ collapsed: true }), false)
  assert.equal(toggleCollapsed({}), true)
  assert.equal(toggleCollapsed(undefined), true)
  assert.equal(toggleCollapsed({ collapsed: true }), !normalizeCollapsed({ collapsed: true }))
  assert.equal(toggleCollapsed({}), !normalizeCollapsed({}))
})

test("sidebarHeaderLine renders the collapse header: the expanded arrow without a count, the collapsed arrow with the account count", () => {
  // The sidebar block's header line: expanded shows the down arrow with the
  // plain title, collapsed shows the right arrow plus the account count - the
  // count rides the COLLAPSED header only (the expanded block already renders
  // the accounts themselves). No pluralization logic: "1 accounts" is the
  // pinned wording, mirroring the aggregate line's own pinned shape.
  assert.equal(sidebarHeaderLine(false, 2), "▼ Mistral Vibe usage")
  assert.equal(sidebarHeaderLine(true, 2), "▶ Mistral Vibe usage, 2 accounts")
  assert.equal(sidebarHeaderLine(false, 0), "▼ Mistral Vibe usage")
  assert.equal(
    sidebarHeaderLine(true, 1),
    "▶ Mistral Vibe usage, 1 accounts",
    "no pluralization: 1 accounts is the pinned wording",
  )
  assert.equal(sidebarHeaderLine(true, 0), "▶ Mistral Vibe usage, 0 accounts")
})

test("normalizeVisible reads visible unless the record carries an explicit { visible: false }; toggleVisible is the negation", () => {
  // The persisted visibility state is a durable-store value read through a
  // normalizer whose default is INVERTED from the collapse's: today's behavior
  // is the VISIBLE surface, so anything absent or corrupt - an empty object
  // (a store written by nothing), an undefined field, a plain string, a
  // truthy-but-not-boolean value - reads VISIBLE (the fail-open default,
  // never a crash and never a silently hidden surface). ONLY the explicit
  // boolean false reads hidden: the user's own visibility choice.
  assert.equal(normalizeVisible({ visible: true }), true)
  assert.equal(normalizeVisible({}), true)
  assert.equal(normalizeVisible(undefined), true)
  assert.equal(normalizeVisible("no"), true)
  assert.equal(normalizeVisible({ visible: "no" }), true)
  assert.equal(normalizeVisible({ visible: 0 }), true)
  assert.equal(normalizeVisible({ visible: false }), false)
  // The toggle is exactly the negation of the normalized read: shown flips
  // to hidden, hidden flips back, and any unknown shape reads visible so
  // its toggle lands on hidden.
  assert.equal(toggleVisible({ visible: true }), false)
  assert.equal(toggleVisible({ visible: false }), true)
  assert.equal(toggleVisible({}), false)
  assert.equal(toggleVisible(undefined), false)
  assert.equal(toggleVisible({ visible: false }), !normalizeVisible({ visible: false }))
  assert.equal(toggleVisible({}), !normalizeVisible({}))
})
