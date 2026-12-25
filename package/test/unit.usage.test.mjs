import assert from "node:assert/strict"
import { test } from "node:test"

// The pure usage module (plan-tui-usage-display-02-execution.md E1, design D1
// and D3 slice 1): every figure comes from injected inputs, every clock is
// injected, no bridge is spawned, nothing touches the network. The
// module-local figure store is exercised directly (the seam src/index.ts
// wires in E2). The line renderers' exact wording is pinned here, without any
// JSX (design D2: all display logic lives in this pure module).

const {
  USAGE_RPC,
  UsageSnapshotSchema,
  aggregateLine,
  aggregateRemaining,
  buildUsageSnapshot,
  daysLabel,
  daysLeft,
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

test("buildUsageSnapshot builds the view model: figures verbatim, real error causes, merged usageLimited, pending accounts, config order", () => {
  resetUsageStore()
  const accounts = [
    { name: "Work", id: "mistral-vibe-work", namespace: "work" },
    { name: "Test", id: "mistral-vibe-test", namespace: "test" },
    { name: "Spare", id: "mistral-vibe-spare", namespace: "spare" },
    { name: "Pending", id: "mistral-vibe-pending", namespace: "pending" },
  ]
  recordUsage(
    { id: "mistral-vibe-work" },
    {
      percentRemaining: 73,
      remaining: 250.5,
      currency: "EUR",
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
    ["mistral-vibe-work", "mistral-vibe-test", "mistral-vibe-spare", "mistral-vibe-pending"],
    "accounts appear in config order",
  )
  const work = snapshot.accounts[0]
  assert.equal(work.name, "Work")
  assert.equal(work.namespace, "work")
  assert.equal(work.percentRemaining, 73)
  assert.equal(work.remaining, 250.5)
  assert.equal(work.currency, "EUR")
  assert.equal(work.resetAt, NOW + 6 * DAY_MS)
  assert.equal(work.fetchedAt, NOW - 1000)
  assert.equal(work.daysLeft, 6, "daysLeft is computed at build time from the injected clock")
  // The windows ride verbatim: the wire shape including counts_for/included and
  // resets_at in BOTH wire forms, exactly the fields the runtime type drops.
  assert.deepEqual(work.windows, [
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

test("aggregateRemaining groups per currency, sums same-currency remaining, names limited accounts, never names pending ones", () => {
  const accounts = [
    { name: "work", id: "mistral-vibe-work", namespace: "work", remaining: 100, currency: "EUR" },
    {
      name: "test",
      id: "mistral-vibe-test",
      namespace: "test",
      remaining: 50.5,
      currency: "EUR",
      usageLimited: { message: "limited", status: 402, observedAt: NOW },
    },
    { name: "other", id: "mistral-vibe-other", namespace: "other", remaining: 30, currency: "USD" },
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
  const usd = groups[1]
  assert.equal(usd.sum, 30)
  assert.deepEqual(usd.limited, [])
  assert.equal(usd.count, 1)
  // A pending account (no figures) contributes zero and is NOT named as limited.
  assert.ok(!groups.some((group) => group.limited.includes("pending")))
})

test("selectedUsage derives the status bar's selection from the model id's leading namespace", () => {
  const snapshot = {
    accounts: [{ name: "Work", id: "mistral-vibe-work", namespace: "work" }],
    auto: true,
    generatedAt: NOW,
  }
  assert.deepEqual(selectedUsage("work/mistral-large-3", snapshot), {
    kind: "account",
    account: { name: "Work", id: "mistral-vibe-work", namespace: "work" },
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
  // The wire contract round-trips a built snapshot.
  resetUsageStore()
  recordUsage(
    { id: "mistral-vibe-work" },
    { percentRemaining: 73, remaining: 250.5, currency: "EUR", resetAt: NOW + 6 * DAY_MS, fetchedAt: NOW },
  )
  const built = buildUsageSnapshot({
    accounts: [{ name: "Work", id: "mistral-vibe-work", namespace: "work" }],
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
    UsageSnapshotSchema.safeParse({ accounts: [{ name: "work" }], auto: false, generatedAt: 0 }).success,
    false,
    "an account entry without the identity triple is malformed",
  )
  assert.equal(UsageSnapshotSchema.safeParse({ auto: false, generatedAt: 0 }).success, false, "accounts is required")
  assert.equal(
    UsageSnapshotSchema.safeParse({ accounts: [], auto: 1, generatedAt: 0 }).success,
    false,
    "auto must be a boolean",
  )
})

test("seedSnapshot builds the all-pending snapshot the TUI seeds its memory store with", () => {
  const seeded = seedSnapshot({
    accounts: [
      { name: "Work", id: "mistral-vibe-work", namespace: "work" },
      { name: "Test", id: "mistral-vibe-test", namespace: "test" },
    ],
    auto: true,
  })
  assert.equal(seeded.auto, true)
  assert.deepEqual(seeded.accounts, [
    { name: "Work", id: "mistral-vibe-work", namespace: "work" },
    { name: "Test", id: "mistral-vibe-test", namespace: "test" },
  ])
  assert.equal(seeded.generatedAt, 0, "the seed is a placeholder, never a real generation (the first pull replaces it)")
  // Every seeded account renders as pending through the line renderer.
  assert.equal(sidebarAccountLine(seeded.accounts[0], NOW), "Work: budget pending")
  assert.equal(statusLine(selectedUsage("work/anything", seeded), seeded, NOW), "Work: budget pending")
})

test("sidebarAccountLine renders every state honestly with its exact wording", () => {
  // A usage-limited account: the API's verbatim sentence plus its status.
  assert.equal(
    sidebarAccountLine(
      {
        name: "work",
        id: "mistral-vibe-work",
        namespace: "work",
        usageLimited: { message: "Your subscribe plan is usage limited.", status: 402, observedAt: NOW },
      },
      NOW,
    ),
    "work: limited - Your subscribe plan is usage limited. (status 402)",
  )
  // A failed fetch: the real cause message, plus the HTTP status when present.
  assert.equal(
    sidebarAccountLine(
      { name: "work", id: "mistral-vibe-work", namespace: "work", error: { message: "boom", status: 403 } },
      NOW,
    ),
    "work: budget failed - boom (status 403)",
  )
  assert.equal(
    sidebarAccountLine({ name: "work", id: "mistral-vibe-work", namespace: "work", error: { message: "boom" } }, NOW),
    "work: budget failed - boom",
  )
  // A pending account.
  assert.equal(
    sidebarAccountLine({ name: "work", id: "mistral-vibe-work", namespace: "work" }, NOW),
    "work: budget pending",
  )
  // A fetched account: percent, days label, then the secondary remaining figure.
  const figures = { percentRemaining: 73, remaining: 250.5, currency: "EUR" }
  assert.equal(
    sidebarAccountLine(
      { name: "work", id: "mistral-vibe-work", namespace: "work", ...figures, resetAt: NOW + 6 * DAY_MS },
      NOW,
    ),
    "work: 73% left, 6d, 250.50 EUR left",
  )
  assert.equal(
    sidebarAccountLine(
      { name: "work", id: "mistral-vibe-work", namespace: "work", ...figures, resetAt: NOW + 5 * HOUR_MS },
      NOW,
    ),
    "work: 73% left, today, 250.50 EUR left",
  )
  assert.equal(
    sidebarAccountLine({ name: "work", id: "mistral-vibe-work", namespace: "work", ...figures }, NOW),
    "work: 73% left, 250.50 EUR left",
    "a payload without reset_at omits the days figure honestly",
  )
  assert.equal(
    sidebarAccountLine(
      { name: "work", id: "mistral-vibe-work", namespace: "work", percentRemaining: 73, resetAt: NOW + 6 * DAY_MS },
      NOW,
    ),
    "work: 73% left, 6d",
    "without remaining and currency there is no secondary figure",
  )
  // The preference order: an error renders over stale figures, a limited state over an error.
  assert.equal(
    sidebarAccountLine(
      { name: "work", id: "mistral-vibe-work", namespace: "work", percentRemaining: 73, error: { message: "boom" } },
      NOW,
    ),
    "work: budget failed - boom",
  )
  assert.equal(
    sidebarAccountLine(
      {
        name: "work",
        id: "mistral-vibe-work",
        namespace: "work",
        error: { message: "boom" },
        usageLimited: { message: "limited", status: 402, observedAt: NOW },
      },
      NOW,
    ),
    "work: limited - limited (status 402)",
  )
})

test("aggregateLine renders the per-currency aggregate with the account count and the named limited accounts", () => {
  assert.equal(
    aggregateLine({ currency: "EUR", sum: 250.5, limited: [], count: 2 }),
    "auto: 250.50 EUR left across 2 accounts",
  )
  assert.equal(
    aggregateLine({ currency: "EUR", sum: 100, limited: ["work", "test"], count: 3 }),
    "auto: 100.00 EUR left across 3 accounts (limited: work, test)",
  )
})

test("statusLine renders the selected account, the auto aggregate per currency, and honest absence", () => {
  const snapshot = {
    accounts: [
      {
        name: "work",
        id: "mistral-vibe-work",
        namespace: "work",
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
  // An account selection with figures: name, percent, days - no secondary figure in the footer.
  assert.equal(statusLine({ kind: "account", account: snapshot.accounts[0] }, snapshot, NOW), "work: 73% left, 6d")
  assert.equal(statusLine({ kind: "account", account: snapshot.accounts[1] }, snapshot, NOW), "test: budget pending")
  // The same honest error and limited states render inline with their real causes.
  assert.equal(
    statusLine(
      {
        kind: "account",
        account: { name: "work", id: "mistral-vibe-work", namespace: "work", error: { message: "boom" } },
      },
      snapshot,
      NOW,
    ),
    "work: budget failed - boom",
  )
  assert.equal(
    statusLine(
      {
        kind: "account",
        account: {
          name: "work",
          id: "mistral-vibe-work",
          namespace: "work",
          usageLimited: { message: "limited", status: 402, observedAt: NOW },
        },
      },
      snapshot,
      NOW,
    ),
    "work: limited - limited (status 402)",
  )
  // An auto selection renders the aggregated remaining per currency group, never a cross-currency sum.
  assert.equal(statusLine({ kind: "auto" }, snapshot, NOW), "auto: 250.50 EUR left")
  const mixed = {
    accounts: [
      ...snapshot.accounts,
      { name: "other", id: "mistral-vibe-other", namespace: "other", remaining: 30, currency: "USD" },
    ],
    auto: true,
    generatedAt: NOW,
  }
  assert.equal(statusLine({ kind: "auto" }, mixed, NOW), "auto: 250.50 EUR left; auto: 30.00 USD left")
  // No selection renders an empty line (the claim stays registered but draws nothing).
  assert.equal(statusLine(undefined, snapshot, NOW), "")
  // An auto selection with no figures anywhere renders nothing either (honest absence).
  const pending = {
    accounts: [{ name: "work", id: "mistral-vibe-work", namespace: "work" }],
    auto: true,
    generatedAt: NOW,
  }
  assert.equal(statusLine({ kind: "auto" }, pending, NOW), "")
})
