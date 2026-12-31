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
//
// The sidebar collapse slice (tests 27-32): the fake context gains the durable
// storage.store seam (the key and the expanded initial state asserted, the
// synchronous mutator mirroring the memory fake), the line walker captures the
// onMouseDown handlers off the <text> elements, and the pins cover the
// default-expanded header, the click-to-collapse one-line shape, the
// byte-for-byte re-expansion, the store residency (fresh renders and pushes
// read the durable store), the collapsed-wraps-honesty behavior and the
// fail-open toggle.
//
// The visibility-commands slice (tests 33-37): the fake's durable store gains
// the two visibility keys (sidebar-usage-visible, statusbar-usage-visible,
// initial { visible: true }) plus a durable seam that seeds a PERSISTED value
// over the initial (what the registered toggle commands write server-side),
// and the pins cover the hidden sidebar (no sidebar claim, the data still
// flows), the hidden status bar (no footer claims), both hidden (no claims at
// all, the pull and push still land), the re-registration (a later
// registration with the setting visible again claims again, the honest states
// returned) and the default-visible persistence across registrations.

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

function fakeTuiContext({ options = {}, model, snapshot, collapseMutation, durable } = {}) {
  const claims = []
  const unregisterCalls = []
  const eventHandlers = new Map()
  let pullCalls = 0
  let store
  let collapseStore
  let sidebarVisibleStore
  let statusbarVisibleStore
  let collapseMutations = 0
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
      // The durable collapse store: the same synchronous mutator shape as the
      // memory fake (the production mutator returns a promise; the fail-open
      // pin injects a throwing one through collapseMutation).
      store: (key, { initial }) => {
        assert.ok(
          ["usage-sidebar-collapsed", "sidebar-usage-visible", "statusbar-usage-visible"].includes(key),
          `the durable store reads a documented key, got: ${key}`,
        )
        // A persisted value wins over the initial (the real durable store
        // only applies the initial when the key is absent): the durable seam
        // is what the visibility commands write server-side.
        const seeded = durable?.[key]
        if (key === "usage-sidebar-collapsed") {
          assert.deepEqual(initial, { collapsed: false }, "the persisted default is the expanded state")
          collapseStore = seeded !== undefined ? { ...seeded } : { ...initial }
          return [
            collapseStore,
            (mutation) => {
              collapseMutations += 1
              if (collapseMutation) return collapseMutation(mutation, collapseStore)
              return mutation(collapseStore)
            },
          ]
        }
        assert.deepEqual(initial, { visible: true }, "the persisted default is the visible state")
        const visible = seeded !== undefined ? { ...seeded } : { ...initial }
        if (key === "sidebar-usage-visible") sidebarVisibleStore = visible
        else statusbarVisibleStore = visible
        return [visible, (mutation) => mutation(visible)]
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
  return {
    context,
    claims,
    unregisterCalls,
    eventHandlers,
    pullCalls: () => pullCalls,
    store: () => store,
    collapseStore: () => collapseStore,
    collapseMutations: () => collapseMutations,
    sidebarVisibleStore: () => sidebarVisibleStore,
    statusbarVisibleStore: () => statusbarVisibleStore,
  }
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
    if (node.type === "text")
      into.push({ fg: node.props?.fg, text: textOf(node.props?.children), onMouseDown: node.props?.onMouseDown })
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
    ["▼ Mistral Vibe usage", "beta", "budget pending"],
    "the seeded initial state renders the collapse header then the two-line pending shape before the pull resolves",
  )
  assert.equal(lines[0].fg, FAKE_THEME.text.base, "the header uses the base text token")
  assert.equal(lines[1].fg, FAKE_THEME.text.muted, "the pending identity line uses the dim token")
  assert.equal(lines[2].fg, FAKE_THEME.text.muted, "the pending figures line uses the dim token")
  const payload = figuresSnapshot()
  pull.resolve(payload)
  await flush()
  assert.equal(store().generatedAt, payload.generatedAt, "the resolved payload lands in the memory store")
  lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.deepEqual(
    lines.map((line) => line.text),
    ["▼ Mistral Vibe usage", "beta", "73.00%, 6d, €12.50 left"],
    "the re-render shows the header then the pulled figures (identity line, then figures with left once)",
  )
  assert.equal(lines[1].fg, FAKE_THEME.text.base, "the identity line uses the base text token")
  assert.equal(lines[2].fg, FAKE_THEME.text.base, "the figures line uses the base text token")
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
    ["▼ Mistral Vibe usage", "beta", "42.00%, 2d, €5.25 left"],
    "the re-rendered sidebar shows the header then the pushed figures (two lines per account)",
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
  assert.equal(lines[0].text, "▼ Mistral Vibe usage", "the collapse header renders first, expanded by default")
  assert.equal(
    lines[1].text,
    "Mistral Vibe usage unavailable: connect ECONNREFUSED 127.0.0.1:28894",
    "the pull failure renders its real cause inline, never a mask",
  )
  assert.equal(lines[1].fg, FAKE_THEME.text.feedback.error.base, "the unavailable line uses the error token")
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
  assert.equal(lines[0].text, "▼ Mistral Vibe usage", "the header stays line 0 through the push")
  assert.equal(lines[1].text, "beta", "the limited account's identity line renders first")
  assert.equal(
    lines[2].text,
    "limited - You have used up your included weekly usage allowance (status 402)",
    "the usage-limited figures line carries the API's verbatim sentence plus status",
  )
  assert.equal(lines[2].fg, FAKE_THEME.text.feedback.error.base, "the limited line uses the error token")
  assert.equal(lines[3].text, "alpha", "the failed account's identity line follows")
  assert.equal(
    lines[4].text,
    "budget failed - bridge crashed mid-fetch (status 500)",
    "the failed fetch carries its real cause plus status",
  )
  assert.equal(lines[4].fg, FAKE_THEME.text.feedback.error.base, "the failed line uses the error token")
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
    texts(byAppend(plain.claims, "sidebar.content").render({ sessionID: "s1" })).slice(0, 2),
    ["▼ Mistral Vibe usage", "Mistral Vibe usage unavailable: socket hang up"],
    "a non-Error pull failure renders its real cause verbatim below the header",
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
      "▼ Mistral Vibe usage",
      "beta",
      "73.00%, 6d, €12.50 left",
      "alpha",
      "limited - You have used up your included weekly usage allowance (status 402)",
      "auto, 2 accounts (limited: alpha)",
      "6d, €12.50 left",
    ],
    "the header renders first, then the per-account two lines (the limited account's own honest state included), then the aggregate's two lines: the auto identity line naming its count and the limited account, then the figures line (no percent without allowance figures)",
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
    ["▼ Mistral Vibe usage", "beta", `73.00%, ${expected}, €12.50 left`],
    "the header renders first, then the rendered figures line carries the label the pure function yields for the render-time clock",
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
    ["▼ Mistral Vibe usage", "beta fixture@example.invalid", "73.00%, 6d, €12.50 left"],
    "the header renders first, then the sidebar's identity line composes the account name and the real account identity (the email rides beside the name), the figures line below",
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
    ["▼ Mistral Vibe usage", "beta", "73.00%, €12.50 left"],
    "without an identity the sidebar shows the account name (the honest fallback), below the header",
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
    ["▼ Mistral Vibe usage", "beta", "73.00% left"],
    "a name-only identity falls back to the account name (the name never renders as the label), below the header",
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
      "▼ Mistral Vibe usage",
      "beta",
      "50.00%, 6d, €250.00 left",
      "alpha",
      "25.00%, 2d, €90.00 left",
      "auto, 2 accounts",
      "54.84%, 2d, €340.00 left",
    ],
    "the header renders first, then the sidebar renders the per-account two lines, then the aggregate's identity line and its figures line (the percent remaining and the closest days)",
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
    ["▼ Mistral Vibe usage", "beta", "73.00%, 6d, €12.50 left"],
    "the surfaces render the header then the snapshot's figures (two lines per account: identity, then figures)",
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
  assert.equal(lines[0].text, "▼ Mistral Vibe usage", "the collapse header renders first, expanded by default")
  assert.equal(
    lines[1].text,
    "Mistral Vibe usage unavailable: connect ECONNREFUSED 127.0.0.1:28894",
    "the pull failure renders its real cause inline, even with empty options",
  )
  assert.equal(lines[1].fg, FAKE_THEME.text.feedback.error.base, "the unavailable line uses the error token")
  assert.equal(lines.length, 2, "no account lines without a seed - the header plus the error line alone")
})

// Test 27, the default-expanded pin: the sidebar block renders the collapse
// header FIRST, expanded by default (today's behavior), in the base text
// token, and the header's <text> element carries the onMouseDown toggle - a
// surface without mouse events simply never invokes it and stays expanded.
test("the sidebar renders the collapse header first: expanded by default, base token, carrying the onMouseDown toggle", async () => {
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
  })
  registerUsageSurfaces(context)
  await flush()
  const lines = renderedLines(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  assert.equal(lines[0].text, "▼ Mistral Vibe usage", "the expanded header is line 0")
  assert.equal(lines[0].fg, FAKE_THEME.text.base, "the header uses the base text token")
  assert.equal(typeof lines[0].onMouseDown, "function", "the header element carries the collapse handler")
  assert.equal(lines[1].text, "beta", "the detail rows render below the header in the expanded default")
})

// Test 28, the click-to-collapse pin: invoking the header's handler collapses
// the block to EXACTLY one line - the header with the account count - with no
// per-account tuples, no aggregate and no pull-error line.
test("clicking the header collapses the block to exactly one line: the header with the account count, no detail rows", async () => {
  const { context, claims, collapseStore, collapseMutations } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
  })
  registerUsageSurfaces(context)
  await flush()
  const sidebar = byAppend(claims, "sidebar.content")
  let lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.ok(lines.length > 1, "the block is expanded with detail rows before the click")
  lines[0].onMouseDown()
  lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.deepEqual(
    lines.map((line) => line.text),
    ["▶ Mistral Vibe usage, 1 accounts"],
    "the collapsed block is EXACTLY one line: the header with the account count, no tuples, no aggregate, no pull-error",
  )
  assert.equal(collapseMutations(), 1, "the toggle went through the durable store's mutator")
  assert.equal(collapseStore().collapsed, true, "the collapsed state lands in the durable store")
})

// Test 29, the click-again pin: clicking the collapsed header re-expands the
// block, and the re-expanded render matches the pre-collapse figures
// byte-for-byte (the collapse never mutates the figures, only their
// visibility).
test("clicking the collapsed header re-expands the block to the same figures byte-for-byte", async () => {
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
  })
  registerUsageSurfaces(context)
  await flush()
  const sidebar = byAppend(claims, "sidebar.content")
  const expandedBefore = texts(sidebar.render({ sessionID: "s1" }))
  renderedLines(sidebar.render({ sessionID: "s1" }))[0].onMouseDown()
  const collapsedLines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.equal(collapsedLines.length, 1, "the block is collapsed")
  assert.equal(typeof collapsedLines[0].onMouseDown, "function", "the collapsed header still carries the handler")
  collapsedLines[0].onMouseDown()
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    expandedBefore,
    "the re-expanded block matches the pre-collapse render byte-for-byte",
  )
})

// Test 30, the persistence pin: the collapse state lives in the DURABLE
// store, never in the render - fresh render invocations read it from the
// store, it survives an unrelated push (the snapshot path never touches it),
// and expanding after the push shows the PUSHED figures.
test("the collapse state lives in the durable store, not the render: it survives fresh renders and pushes, and expands to the pushed figures", async () => {
  const { context, claims, eventHandlers, collapseStore } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
  })
  registerUsageSurfaces(context)
  await flush()
  const sidebar = byAppend(claims, "sidebar.content")
  renderedLines(sidebar.render({ sessionID: "s1" }))[0].onMouseDown()
  assert.equal(collapseStore().collapsed, true, "the click wrote the durable store")
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    ["▶ Mistral Vibe usage, 1 accounts"],
    "a fresh render invocation (no click between) still reads collapsed from the store",
  )
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    ["▶ Mistral Vibe usage, 1 accounts"],
    "and so does the next one: the render holds no collapse state of its own",
  )
  // An unrelated push mutates only the snapshot: the block stays collapsed.
  eventHandlers.get("updated")({
    data: {
      accounts: [
        {
          ...betaIdentity,
          percentRemaining: 42,
          remaining: 5.25,
          currency: "EUR",
          resetAt: Date.now() + 2.5 * DAY_MS,
          fetchedAt: 1_700_000_000_007,
        },
      ],
      auto: false,
      generatedAt: 1_700_000_000_008,
    },
  })
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    ["▶ Mistral Vibe usage, 1 accounts"],
    "the push never reset the collapse state (the snapshot path does not touch it)",
  )
  renderedLines(sidebar.render({ sessionID: "s1" }))[0].onMouseDown()
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    ["▼ Mistral Vibe usage", "beta", "42.00%, 2d, €5.25 left"],
    "expanding after the push shows the PUSHED figures (the collapse hid rows, never mutated them)",
  )
})

// Test 31, the collapsed-wraps-honesty pin (test 19's rejected-pull scenario):
// collapsing hides the honest states (a user-initiated visibility choice), and
// expanding returns the REAL pull-error cause inline - the collapse wraps the
// honest states, never replaces them.
test("the collapse wraps the honest states: collapsed hides the pull-error line, expanding returns the real cause inline", async () => {
  const pull = deferred()
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }, { name: "alpha" }] },
    snapshot: pull.promise,
  })
  registerUsageSurfaces(context)
  pull.reject(new Error("connect ECONNREFUSED 127.0.0.1:28894"))
  await flush()
  const sidebar = byAppend(claims, "sidebar.content")
  let lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  assert.equal(
    lines[1].text,
    "Mistral Vibe usage unavailable: connect ECONNREFUSED 127.0.0.1:28894",
    "expanded: the real pull-error cause renders inline (never a mask)",
  )
  lines[0].onMouseDown()
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    ["▶ Mistral Vibe usage, 2 accounts"],
    "collapsed: the header alone (the user-initiated visibility choice hides the error line)",
  )
  lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  lines[0].onMouseDown()
  assert.equal(
    renderedLines(sidebar.render({ sessionID: "s1" }))[1].text,
    "Mistral Vibe usage unavailable: connect ECONNREFUSED 127.0.0.1:28894",
    "expanded again: the honest pull-error cause returns inline - the collapse hid it, never replaced it",
  )
})

// Test 32, the fail-open toggle pin: a THROWING store mutator (a failing
// durable write) never crashes the handler, and the render keeps the previous
// state - the collapse degrades to the state on disk, never to a crash.
test("a throwing collapse mutator never crashes the toggle and the render keeps the previous state (fail open)", async () => {
  const { context, claims } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    collapseMutation: () => {
      throw new Error("disk full")
    },
  })
  registerUsageSurfaces(context)
  await flush()
  const sidebar = byAppend(claims, "sidebar.content")
  const lines = renderedLines(sidebar.render({ sessionID: "s1" }))
  const before = lines.map((line) => line.text)
  assert.doesNotThrow(() => lines[0].onMouseDown(), "the toggle never crashes on a failing store write")
  assert.deepEqual(
    texts(sidebar.render({ sessionID: "s1" })),
    before,
    "the render keeps the previous (expanded) state after the failed toggle",
  )
})

// Test 33, the hidden-sidebar pin: a persisted sidebar-usage-visible of false
// skips the sidebar CLAIM (honestly absent, not an empty render), while the
// two footer claims still register and the data still flows - the pull runs
// and the push mutates the live view for the surfaces that remain visible.
test("a hidden sidebar setting skips the sidebar claim; the footers claim and the data still flows", async () => {
  const { context, claims, eventHandlers, pullCalls, store, sidebarVisibleStore } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    model: { providerID: "mistral-vibe-beta", modelID: "beta/mistral-small-latest" },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable: { "sidebar-usage-visible": { visible: false } },
  })
  registerUsageSurfaces(context)
  await flush()
  assert.equal(pullCalls(), 1, "the pull runs regardless of the visibility settings")
  assert.equal(byAppend(claims, "sidebar.content"), undefined, "no sidebar claim when the setting reads hidden")
  assert.ok(byAppend(claims, "home.footer.status"), "the home footer still claims")
  assert.ok(byAppend(claims, "prompt.footer.status"), "the prompt footer still claims")
  assert.deepEqual(sidebarVisibleStore(), { visible: false }, "the hidden state lives in the durable store")
  // The data flows for the visible surfaces: the push mutates the live view
  // and the footer renders the pushed figures.
  eventHandlers.get("updated")({
    data: {
      accounts: [
        {
          ...betaIdentity,
          percentRemaining: 42,
          remaining: 5.25,
          currency: "EUR",
          resetAt: Date.now() + 2.5 * DAY_MS,
          fetchedAt: 1_700_000_000_009,
        },
      ],
      auto: false,
      generatedAt: 1_700_000_000_010,
    },
  })
  assert.equal(
    store().generatedAt,
    1_700_000_000_010,
    "the push still mutates the live view when the sidebar is hidden",
  )
  assert.deepEqual(
    texts(byAppend(claims, "home.footer.status").render({})),
    ["beta: 42.00% left, 2d"],
    "the visible footer renders the pushed figures",
  )
})

// Test 34, the hidden-status-bar pin: a persisted statusbar-usage-visible of
// false skips BOTH footer claims, while the sidebar claim still registers
// (its block renders unchanged - the footers' wording is untouched by design).
test("a hidden status bar setting skips both footer claims; the sidebar claim stays and renders", async () => {
  const { context, claims, pullCalls } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable: { "statusbar-usage-visible": { visible: false } },
  })
  registerUsageSurfaces(context)
  await flush()
  assert.equal(pullCalls(), 1, "the pull runs regardless of the visibility settings")
  assert.equal(byAppend(claims, "home.footer.status"), undefined, "no home footer claim when the setting reads hidden")
  assert.equal(
    byAppend(claims, "prompt.footer.status"),
    undefined,
    "no prompt footer claim when the setting reads hidden",
  )
  const lines = renderedLines(byAppend(claims, "sidebar.content").render({ sessionID: "s1" }))
  assert.deepEqual(
    lines.map((line) => line.text),
    ["▼ Mistral Vibe usage", "beta", "73.00%, 6d, €12.50 left"],
    "the sidebar block renders today's shape (the visibility choice never rewrites it)",
  )
})

// Test 35, the both-hidden pin: with both settings hidden NO claim is made at
// all - honestly absent, never an empty render - but the pull still ran and
// the push subscription still landed: the data flows, only the display hides.
test("both settings hidden claim nothing, but the pull ran and the push subscription still landed", async () => {
  const { context, claims, eventHandlers, pullCalls, store } = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable: { "sidebar-usage-visible": { visible: false }, "statusbar-usage-visible": { visible: false } },
  })
  const cleanups = registerUsageSurfaces(context)
  await flush()
  assert.equal(pullCalls(), 1, "the pull runs regardless of the visibility settings")
  assert.equal(claims.length, 0, "no claims at all when both surfaces are hidden")
  assert.ok(eventHandlers.has("updated"), "the push subscription still lands: the data flows, only the display hides")
  eventHandlers.get("updated")({
    data: {
      accounts: [{ ...betaIdentity, percentRemaining: 42 }],
      auto: false,
      generatedAt: 1_700_000_000_020,
    },
  })
  assert.equal(store().generatedAt, 1_700_000_000_020, "the push still mutates the live view with every claim hidden")
  for (const cleanup of cleanups) cleanup()
})

// Test 36, the re-registration pin: a hidden setting skips the claim at
// registration, and a LATER registration (a fresh registerUsageSurfaces call -
// the TUI restart or plugin reload after the toggle command wrote visible
// again) claims the surface back with today's honest shape. The visibility
// choice hides the surface; it never deletes the honest states.
test("a later registration with the setting visible again claims the sidebar back with today's shape", async () => {
  const durable = { "sidebar-usage-visible": { visible: false } }
  const hidden = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable,
  })
  registerUsageSurfaces(hidden.context)
  await flush()
  assert.equal(byAppend(hidden.claims, "sidebar.content"), undefined, "hidden at registration: no sidebar claim")
  // The toggle command's write lands in the same durable backing.
  durable["sidebar-usage-visible"] = { visible: true }
  const shown = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable,
  })
  registerUsageSurfaces(shown.context)
  await flush()
  assert.deepEqual(
    texts(byAppend(shown.claims, "sidebar.content").render({ sessionID: "s1" })),
    ["▼ Mistral Vibe usage", "beta", "73.00%, 6d, €12.50 left"],
    "visible again at the later registration: the claim returns with today's honest shape",
  )
})

// Test 37, the default-visible persistence pin: with nothing persisted both
// settings read their { visible: true } default, every surface claims exactly
// today's shape, and the untouched durable state persists across
// registrations (a second fresh registration over the same backing still
// claims all three).
test("the visible default persists across registrations: two fresh registrations claim today's three surfaces", async () => {
  const durable = {}
  const first = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable,
  })
  registerUsageSurfaces(first.context)
  await flush()
  assert.equal(first.claims.length, 3, "the visible default claims all three surfaces")
  const second = fakeTuiContext({
    options: { accounts: [{ name: "beta" }] },
    snapshot: Promise.resolve(figuresSnapshot()),
    durable,
  })
  registerUsageSurfaces(second.context)
  await flush()
  assert.equal(second.claims.length, 3, "the untouched durable state still reads visible at the next registration")
  assert.ok(byAppend(second.claims, "sidebar.content"), "the sidebar claim is back at the second registration")
  assert.ok(byAppend(second.claims, "home.footer.status"), "the home footer claim is back")
  assert.ok(byAppend(second.claims, "prompt.footer.status"), "the prompt footer claim is back")
})
