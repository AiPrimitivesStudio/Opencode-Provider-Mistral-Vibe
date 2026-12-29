import assert from "node:assert/strict"
import { test } from "node:test"
import { registerUsageSurfaces } from "../src/tui-usage.tsx"
import { USAGE_RPC, daysLabel } from "../src/usage.ts"

// The wiring test (design D3 slice 3, tests 15-22): the fake TUI context (the
// unit.tui.test.mjs precedent - a plain object with the used surface areas),
// plus the jsx-runtime stub descriptors the extended test loader produces. The
// test walks plain { type, props } trees: no renderer, no network, no spawning,
// and this file failing to load before the loader extension is itself the
// loader's pin (plan entry E4).

const DAY_MS = 86_400_000

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

// The fake theme: plain marker strings distinguish the tokens the surfaces use
// (figure lines in the base text token, pending in the dim token, error and
// limited lines in the error token; the real token fields are typed by the
// @opencode/theme devDependency and tsc catches a wrong name).
const FAKE_THEME = {
  text: {
    base: "text-base",
    muted: "text-muted",
    feedback: { error: { base: "error-base" } },
  },
}

function fakeTuiContext({ options = {}, model, snapshot } = {}) {
  const claims = []
  const unregisterCalls = []
  const eventHandlers = new Map()
  let pullCalls = 0
  let store
  const context = {
    options,
    theme: FAKE_THEME,
    client: {
      rpc: (definition) => {
        assert.equal(definition, USAGE_RPC, "the pull and push ride the plugin's USAGE_RPC port")
        return {
          snapshot: (input) => {
            pullCalls += 1
            assert.deepEqual(input, {}, "the pull sends the port's empty input")
            return snapshot
          },
          events: {
            on: (name, handler) => {
              eventHandlers.set(name, handler)
              return () => eventHandlers.delete(name)
            },
          },
        }
      },
    },
    storage: {
      memory: (key, { initial }) => {
        assert.equal(key, "usage-snapshot", "the live view is the memory store under its documented key")
        store = { ...initial }
        return [store, (mutation) => mutation(store)]
      },
    },
    ui: {
      slot: (claim) => {
        claims.push(claim)
        return () => unregisterCalls.push(claim)
      },
      model: { current: () => model },
    },
  }
  return { context, claims, unregisterCalls, eventHandlers, pullCalls: () => pullCalls, store: () => store }
}

// Walk the stub descriptors: collect every <text> element's joined string and fg.
const textOf = (children) => {
  if (children === null || children === undefined || typeof children === "boolean") return ""
  if (typeof children === "string" || typeof children === "number") return String(children)
  if (Array.isArray(children)) return children.map(textOf).join("")
  return ""
}

function renderedLines(node, into = []) {
  if (node === null || node === undefined || typeof node === "boolean") return into
  if (Array.isArray(node)) {
    for (const entry of node) renderedLines(entry, into)
    return into
  }
  if (typeof node?.type === "string") {
    if (node.type === "text") into.push({ fg: node.props?.fg, text: textOf(node.props?.children) })
    else renderedLines(node.props?.children, into)
  }
  return into
}

const byAppend = (claims, path) => claims.find((claim) => claim.append === path)
const texts = (node) => renderedLines(node).map((line) => line.text)

const betaIdentity = { name: "beta", id: "mistral-vibe-beta", namespace: "beta" }
const alphaIdentity = { name: "alpha", id: "mistral-vibe-alpha", namespace: "alpha" }

const figuresSnapshot = () => ({
  accounts: [
    {
      ...betaIdentity,
      percentRemaining: 73,
      remaining: 12.5,
      currency: "EUR",
      resetAt: Date.now() + 6.5 * DAY_MS,
      fetchedAt: 1_700_000_000_000,
    },
  ],
  auto: false,
  generatedAt: 1_700_000_000_001,
})

// Test 15, the three-claims pin: setup registers exactly the three documented
// append claims (never replace) and returns the cleanups that tear them down.
test("registerUsageSurfaces claims sidebar.content, home.footer.status and prompt.footer.status, never replaces, and returns the cleanups", () => {
  const { context, claims, unregisterCalls, eventHandlers } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve({ accounts: [], auto: false, generatedAt: 0 }),
  })
  const cleanups = registerUsageSurfaces(context)
  assert.equal(claims.length, 3, "exactly three claims")
  assert.ok(byAppend(claims, "sidebar.content"), "the sidebar.content claim")
  assert.ok(byAppend(claims, "home.footer.status"), "the home.footer.status claim")
  assert.ok(byAppend(claims, "prompt.footer.status"), "the prompt.footer.status claim")
  assert.equal(
    claims.every((claim) => claim.replace === undefined && claim.prepend === undefined),
    true,
    "append placement only, never replace",
  )
  for (const cleanup of cleanups) cleanup()
  assert.equal(unregisterCalls.length, 3, "every claim's unregister runs")
  assert.equal(eventHandlers.has("updated"), false, "the push subscription is cleaned up too")
})

// Test 16, the zero-account pin, re-pinned to the snapshot-decided silence: the
// TUI client loads plugin options from cli.json, not the opencode.json the
// plugin is configured in, so context.options can arrive EMPTY (the root cause
// of the live silent black hole). The zero-account decision therefore trusts
// the SERVER's snapshot: the pull runs first and a snapshot with no accounts
// claims nothing - the honest empty state, preserved via the snapshot itself.
test("a zero-account snapshot claims nothing: the pull runs and the snapshot decides the silence", async () => {
  const { context, claims, pullCalls, store } = fakeTuiContext({
    options: {},
    snapshot: Promise.resolve({ accounts: [], auto: false, generatedAt: 0 }),
  })
  const cleanups = registerUsageSurfaces(context)
  await flush()
  assert.equal(
    pullCalls(),
    1,
    "the pull ran: the silence is the snapshot's verdict, never an options-based early return",
  )
  assert.equal(claims.length, 0, "no claims without accounts")
  assert.equal(cleanups.length, 0, "no cleanups without claims")
  assert.deepEqual(store().accounts, [], "the seeded view stays empty")
})

// Test 17, the pull pin: setup pulls exactly once, the resolved payload lands
// in the memory store, and the seeded all-pending state renders BEFORE the pull
// resolves.
test("setup pulls the snapshot once and the seeded state renders honest pending lines before the pull resolves", async () => {
  const pull = deferred()
  const { context, claims, pullCalls, store } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: pull.promise,
  })
  registerUsageSurfaces(context)
  assert.equal(pullCalls(), 1, "exactly one pull at setup")
  const sidebar = byAppend(claims, "sidebar.content")
  let lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.deepEqual(
    lines.map((line) => line.text),
    ["beta", "budget pending"],
    "the seeded initial state renders the two-line pending shape before the pull resolves",
  )
  assert.equal(lines[0].fg, FAKE_THEME.text.muted, "the pending identity line uses the dim token")
  assert.equal(lines[1].fg, FAKE_THEME.text.muted, "the pending figures line uses the dim token")
  const payload = figuresSnapshot()
  pull.resolve(payload)
  await flush()
  assert.equal(store().generatedAt, payload.generatedAt, "the resolved payload lands in the memory store")
  lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.deepEqual(
    lines.map((line) => line.text),
    ["beta", "73.00%, 6d, €12.50 left"],
    "the re-render shows the pulled figures (identity line, then figures with left once)",
  )
  assert.equal(lines[0].fg, FAKE_THEME.text.base, "the identity line uses the base text token")
  assert.equal(lines[1].fg, FAKE_THEME.text.base, "the figures line uses the base text token")
})

// Test 18, the reactive pin: invoking the recorded updated handler with a fresh
// payload mutates the memory store and the re-rendered descriptors show the new
// figures - the store-to-JSX wiring end to end.
test("the updated push mutates the store and the re-rendered descriptors show the new figures", async () => {
  const { context, claims, eventHandlers, store } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    model: { providerID: "mistral-vibe-beta", modelID: "beta/mistral-small-latest" },
    snapshot: Promise.resolve(figuresSnapshot()),
  })
  registerUsageSurfaces(context)
  await flush()
  const handler = eventHandlers.get("updated")
  assert.ok(handler, "setup subscribed to the updated event")
  handler({
    data: {
      accounts: [
        {
          ...betaIdentity,
          percentRemaining: 42,
          remaining: 5.25,
          currency: "EUR",
          resetAt: Date.now() + 2.5 * DAY_MS,
          fetchedAt: 1_700_000_000_002,
        },
      ],
      auto: false,
      generatedAt: 1_700_000_000_003,
    },
  })
  assert.equal(store().generatedAt, 1_700_000_000_003, "the push mutated the memory store")
  assert.deepEqual(
    texts(byAppend(claims, "sidebar.content").render({ sessionID: "s1" })),
    ["beta", "42.00%, 2d, €5.25 left"],
    "the re-rendered sidebar shows the pushed figures (two lines per account)",
  )
  assert.deepEqual(
    texts(byAppend(claims, "home.footer.status").render({})),
    ["beta: 42.00% left, 2d"],
    "the re-rendered status line shows the pushed figures",
  )
})

// Test 19, the honest-states pin: a usage-limited account carries the API's
// verbatim sentence, a failed fetch carries its real cause, and a pull failure
// renders "usage unavailable" with its real error inline (never a mask) - and a
// later good push clears the stale pull error.
test("the honest states render verbatim: usage-limited, fetch failure, and a pull failure with its real cause", async () => {
  const pull = deferred()
  const { context, claims, eventHandlers } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }, { name: "alpha" }] },
    snapshot: pull.promise,
  })
  registerUsageSurfaces(context)
  pull.reject(new Error("connect ECONNREFUSED 127.0.0.1:28894"))
  await flush()
  let lines = renderedLines(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  assert.equal(
    lines[0].text,
    "Mistral Vibe usage unavailable: connect ECONNREFUSED 127.0.0.1:28894",
    "the pull failure renders its real cause inline, never a mask",
  )
  assert.equal(lines[0].fg, FAKE_THEME.text.feedback.error.base, "the unavailable line uses the error token")
  assert.ok(
    lines.some((line) => line.text === "beta"),
    "the account identity lines still render below the pull error",
  )
  assert.ok(
    lines.some((line) => line.text === "budget pending"),
    "the account figures lines still render below the pull error",
  )
  const handler = eventHandlers.get("updated")
  assert.ok(handler, "setup subscribed to the updated event")
  handler({
    data: {
      accounts: [
        {
          ...betaIdentity,
          usageLimited: {
            message: "You have used up your included weekly usage allowance",
            status: 402,
            observedAt: 1_700_000_000_000,
          },
        },
        { ...alphaIdentity, error: { message: "bridge crashed mid-fetch", status: 500 } },
      ],
      auto: false,
      generatedAt: 1_700_000_000_004,
    },
  })
  lines = renderedLines(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  assert.equal(lines[0].text, "beta", "the limited account's identity line renders first")
  assert.equal(
    lines[1].text,
    "limited - You have used up your included weekly usage allowance (status 402)",
    "the usage-limited figures line carries the API's verbatim sentence plus status",
  )
  assert.equal(lines[1].fg, FAKE_THEME.text.feedback.error.base, "the limited line uses the error token")
  assert.equal(lines[2].text, "alpha", "the failed account's identity line follows")
  assert.equal(
    lines[3].text,
    "budget failed - bridge crashed mid-fetch (status 500)",
    "the failed fetch carries its real cause plus status",
  )
  assert.equal(lines[3].fg, FAKE_THEME.text.feedback.error.base, "the failed line uses the error token")
  assert.equal(
    lines.some((line) => line.text.startsWith("Mistral Vibe usage unavailable")),
    false,
    "the later good push cleared the stale pull error",
  )
  // a non-Error rejection still renders its real cause (String(error)), never a mask
  const nonErrorPull = deferred()
  const plain = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: nonErrorPull.promise,
  })
  registerUsageSurfaces(plain.context)
  nonErrorPull.reject("socket hang up")
  await flush()
  assert.deepEqual(
    texts(byAppend(plain.claims, "sidebar.content").render({ sessionID: "s1" })).slice(0, 1),
    ["Mistral Vibe usage unavailable: socket hang up"],
    "a non-Error pull failure renders its real cause verbatim",
  )
})

// Test 20, the selected-account pin: with a namespaced model selected the status
// claim renders that account's figures, with the auto namespace it renders the
// aggregate, and with no model it renders nothing.
test("the status line follows the selected model: the account, the auto aggregate, or honest absence", async () => {
  const figures = figuresSnapshot()
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }, { name: "alpha" }] },
    model: { providerID: "mistral-vibe-beta", modelID: "beta/mistral-small-latest" },
    snapshot: Promise.resolve(figures),
  })
  registerUsageSurfaces(context)
  await flush()
  assert.deepEqual(
    texts(byAppend(claims, "home.footer.status").render({})),
    ["beta: 73.00% left, 6d"],
    "the selected account's figures, without the secondary remaining figure",
  )
  assert.deepEqual(
    texts(byAppend(claims, "prompt.footer.status").render({ sessionID: "s1", mode: "normal", showDetails: false })),
    ["beta: 73.00% left, 6d"],
    "the prompt footer renders the same line",
  )
  // the auto namespace renders the aggregated remaining per currency group
  // (no allowance figures in this snapshot, so no aggregated percent)
  context.ui.model.current = () => ({ providerID: "mistral-vibe-auto", modelID: "auto/mistral-small-latest" })
  assert.deepEqual(
    texts(byAppend(claims, "home.footer.status").render({})),
    ["auto: €12.50 left, 6d"],
    "the auto selection renders the aggregate, not the bound account",
  )
  // no model picked: honest absence (the claim stays registered but draws nothing)
  context.ui.model.current = () => undefined
  assert.deepEqual(texts(byAppend(claims, "home.footer.status").render({})), [""], "no selection renders an empty line")
})

// Test 21, the aggregate pin: under auto the sidebar block renders the
// per-currency aggregate lines with the named limited accounts.
test("under auto the sidebar block renders the per-currency aggregate lines with named limited accounts", async () => {
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }, { name: "alpha" }] },
    snapshot: Promise.resolve({
      accounts: [
        {
          ...betaIdentity,
          percentRemaining: 73,
          remaining: 12.5,
          currency: "EUR",
          resetAt: Date.now() + 6.5 * DAY_MS,
        },
        {
          ...alphaIdentity,
          currency: "EUR",
          usageLimited: {
            message: "You have used up your included weekly usage allowance",
            status: 402,
            observedAt: 1_700_000_000_000,
          },
        },
      ],
      auto: true,
      generatedAt: 1_700_000_000_005,
    }),
  })
  registerUsageSurfaces(context)
  await flush()
  const lines = texts(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  assert.deepEqual(
    lines,
    [
      "beta",
      "73.00%, 6d, €12.50 left",
      "alpha",
      "limited - You have used up your included weekly usage allowance (status 402)",
      "auto, 2 accounts (limited: alpha)",
      "6d, €12.50 left",
    ],
    "the per-account two lines render (the limited account's own honest state included), then the aggregate's two lines: the auto identity line naming its count and the limited account, then the figures line (no percent without allowance figures)",
  )
})

// Test 22, the days pin: the rendered days figure derives from resetAt against
// the render-time clock, pinned through the pure label functions with two
// injected now values (the JSX path calls them).
test("the days figure derives from resetAt against the render-time clock (the pure label functions, two injected nows)", async () => {
  const resetAt = 1_800_000_000_000
  assert.equal(daysLabel(resetAt, resetAt - 6.5 * DAY_MS), "6d", "6.5 days out floors to 6d")
  assert.equal(daysLabel(resetAt, resetAt - 3.5 * DAY_MS), "3d", "the same resetAt against a later now yields 3d")
  assert.equal(daysLabel(resetAt, resetAt - 5 * 60 * 60 * 1000), "today", "under a day renders today")
  assert.equal(daysLabel(resetAt, resetAt), "", "a past resetAt renders nothing (honest omission)")
  // the JSX path calls the same pure functions: the rendered line carries the
  // label for the CURRENT clock (Date.now() read inside the render).
  const resetAtNow = Date.now() + 6.5 * DAY_MS
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve({
      accounts: [{ ...betaIdentity, percentRemaining: 73, remaining: 12.5, currency: "EUR", resetAt: resetAtNow }],
      auto: false,
      generatedAt: 1_700_000_000_006,
    }),
  })
  registerUsageSurfaces(context)
  await flush()
  const expected = daysLabel(resetAtNow, Date.now())
  assert.equal(expected, "6d")
  assert.deepEqual(
    texts(byAppend(claims, "sidebar.content").render({ sessionID: "s1" })),
    ["beta", `73.00%, ${expected}, €12.50 left`],
    "the rendered figures line carries the label the pure function yields for the render-time clock",
  )
})

// Test 23, the identity pin: the SIDEBAR's per-account line composes the
// user-added ACCOUNT NAME with the real Mistral account identity (the ID
// token's email) as its label ("name email"), while the FOOTER status lines
// keep the ACCOUNT NAME exactly as before - and without an identity email the
// sidebar falls back to the account name alone, honestly.
test("the sidebar line composes the account name and the identity email, and the footer keeps the account name; the fallback is honest", async () => {
  const identity = { email: "fixture@example.invalid", name: "Fixture Name" }
  const figures = {
    ...betaIdentity,
    identity,
    percentRemaining: 73,
    remaining: 12.5,
    currency: "EUR",
    resetAt: Date.now() + 6.5 * DAY_MS,
  }
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    model: { providerID: "mistral-vibe-beta", modelID: "beta/mistral-small-latest" },
    snapshot: Promise.resolve({ accounts: [figures], auto: false, generatedAt: 1_700_000_000_010 }),
  })
  registerUsageSurfaces(context)
  await flush()
  assert.deepEqual(
    texts(byAppend(claims, "sidebar.content").render({ sessionID: "s1" })),
    ["beta fixture@example.invalid", "73.00%, 6d, €12.50 left"],
    "the sidebar's identity line composes the account name and the real account identity (the email rides beside the name), the figures line below",
  )
  assert.deepEqual(
    texts(byAppend(claims, "home.footer.status").render({})),
    ["beta: 73.00% left, 6d"],
    "the footer status line keeps the ACCOUNT NAME and its one-line shape (the identity never renders there)",
  )
  // Without an identity (an API-key account has no ID token) the sidebar
  // falls back to the account name; the footer is unchanged either way.
  const { context: plainContext, claims: plainClaims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve({
      accounts: [{ ...betaIdentity, percentRemaining: 73, remaining: 12.5, currency: "EUR" }],
      auto: false,
      generatedAt: 1_700_000_000_011,
    }),
  })
  registerUsageSurfaces(plainContext)
  await flush()
  assert.deepEqual(
    texts(byAppend(plainClaims, "sidebar.content").render({ sessionID: "s1" })),
    ["beta", "73.00%, €12.50 left"],
    "without an identity the sidebar shows the account name (the honest fallback)",
  )
  // A name-only identity never renders the ID token's name: without an email
  // the account name stays the label ALONE (the sidebar never renders the ID
  // token's name claim).
  const { context: namedContext, claims: namedClaims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve({
      accounts: [{ ...betaIdentity, identity: { name: "Fixture Name" }, percentRemaining: 73 }],
      auto: false,
      generatedAt: 1_700_000_000_012,
    }),
  })
  registerUsageSurfaces(namedContext)
  await flush()
  assert.deepEqual(
    texts(byAppend(namedClaims, "sidebar.content").render({ sessionID: "s1" })),
    ["beta", "73.00% left"],
    "a name-only identity falls back to the account name (the name never renders as the label)",
  )
})

// Test 24, the aggregate pin: under auto the sidebar aggregate line and the
// footer's auto line both carry the aggregated percent REMAINING (100 minus
// the combined used over the combined allowance, no used qualifier) and the
// closest renewal's days figure.
test("under auto the aggregate lines carry the aggregated percent remaining and the closest renewal's days through the wiring", async () => {
  const now = Date.now()
  const accounts = [
    {
      ...betaIdentity,
      percentRemaining: 50,
      remaining: 250,
      initialBudget: 500,
      currency: "EUR",
      resetAt: now + 6.5 * DAY_MS,
    },
    {
      ...alphaIdentity,
      percentRemaining: 25,
      remaining: 90,
      initialBudget: 120,
      currency: "EUR",
      resetAt: now + 2.5 * DAY_MS,
    },
  ]
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }, { name: "alpha" }] },
    model: { providerID: "mistral-vibe-auto", modelID: "auto/mistral-small-latest" },
    snapshot: Promise.resolve({ accounts, auto: true, generatedAt: 1_700_000_000_013 }),
  })
  registerUsageSurfaces(context)
  await flush()
  const lines = texts(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  // The combined used is 250 (of 500) + 30 (of 120) = 280 over the combined
  // allowance 620 = 45.16% used, so the percent REMAINING is 54.84%, and the
  // closest renewal is the alpha account's (2d out).
  assert.deepEqual(
    lines,
    [
      "beta",
      "50.00%, 6d, €250.00 left",
      "alpha",
      "25.00%, 2d, €90.00 left",
      "auto, 2 accounts",
      "54.84%, 2d, €340.00 left",
    ],
    "the sidebar renders the per-account two lines, then the aggregate's identity line and its figures line (the percent remaining and the closest days)",
  )
  assert.deepEqual(
    texts(byAppend(claims, "home.footer.status").render({})),
    ["auto: €340.00 left, 54.84%, 2d"],
    "the footer's auto line carries the same aggregate figures in its leaner one-line shape",
  )
})

// Test 25, the options-delivery fault pin (the live black-hole bug): a TUI
// context whose options arrived EMPTY (the TUI client loads plugin options
// from cli.json, not the opencode.json the plugin is configured in) must still
// claim the surfaces when the SERVER's snapshot carries accounts - the
// snapshot is the source of truth for account identity, never the TUI-side
// options delivery.
test("empty options still claim the surfaces when the server's snapshot carries accounts", async () => {
  const payload = figuresSnapshot()
  const { context, claims, pullCalls, store, unregisterCalls, eventHandlers } = fakeTuiContext({
    options: {},
    snapshot: Promise.resolve(payload),
  })
  const cleanups = registerUsageSurfaces(context)
  await flush()
  assert.equal(pullCalls(), 1, "the pull runs before any zero-account decision")
  assert.equal(claims.length, 3, "the three claims are made from the snapshot's accounts")
  assert.ok(byAppend(claims, "sidebar.content"), "the sidebar.content claim")
  assert.ok(byAppend(claims, "home.footer.status"), "the home.footer.status claim")
  assert.ok(byAppend(claims, "prompt.footer.status"), "the prompt.footer.status claim")
  assert.equal(store().pullError, undefined, "no pull error on success")
  assert.deepEqual(store().accounts, payload.accounts, "the seeded view carries the snapshot's accounts")
  assert.equal(store().auto, payload.auto, "the auto flag rides from the snapshot")
  assert.equal(store().generatedAt, payload.generatedAt, "the snapshot's generation time rides along")
  assert.deepEqual(
    texts(byAppend(claims, "sidebar.content").render({ sessionID: "s1" })),
    ["beta", "73.00%, 6d, €12.50 left"],
    "the surfaces render the snapshot's figures (two lines per account: identity, then figures)",
  )
  for (const cleanup of cleanups) cleanup()
  assert.equal(unregisterCalls.length, 3, "every claim's unregister runs")
  assert.equal(eventHandlers.has("updated"), false, "the push subscription is cleaned up too")
})

// Test 26, the never-silent pin under the options-delivery fault: an empty
// options context PLUS a failed pull must not be silent - the claims are made
// so the honest pull-error line renders with its real cause (never a mask).
test("empty options with a failed pull still claim the surfaces and render the pull error's real cause", async () => {
  const pull = deferred()
  const { context, claims } = fakeTuiContext({ options: {}, snapshot: pull.promise })
  registerUsageSurfaces(context)
  pull.reject(new Error("connect ECONNREFUSED 127.0.0.1:28894"))
  await flush()
  assert.equal(claims.length, 3, "the claims are made so the error line renders - never silent")
  const lines = renderedLines(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  assert.equal(
    lines[0].text,
    "Mistral Vibe usage unavailable: connect ECONNREFUSED 127.0.0.1:28894",
    "the pull failure renders its real cause inline, even with empty options",
  )
  assert.equal(lines[0].fg, FAKE_THEME.text.feedback.error.base, "the unavailable line uses the error token")
  assert.equal(lines.length, 1, "no account lines without a seed - the error line alone")
})
