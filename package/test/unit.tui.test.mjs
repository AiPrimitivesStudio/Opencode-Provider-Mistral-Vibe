import assert from "node:assert/strict"
import { test } from "node:test"
import tui from "../src/tui.ts"
import { _setLatestFetcher } from "../src/update.ts"

// The TUI part reads the plugin options, runs the gated check through the
// injectable fetch seam and shows at most one toast per 30-day window. The
// fake context stands in for the TUI plugin context (toast + durable store);
// it also carries the client + memory areas the usage surfaces now touch in
// EVERY TUI instance (the pull runs before the zero-account decision, so a
// zero-account snapshot - not an options-based early return - decides the
// silence): the rpc answers the honest empty snapshot, so no surface claims.

function fakeContext({ options, state = { lastCheck: 0 }, deaths } = {}) {
  const toasts = []
  const readKeys = []
  let current = { ...state }
  const context = {
    options,
    client: {
      rpc: () => ({
        snapshot: async () => ({ accounts: [], auto: false, generatedAt: 0 }),
        events: { on: () => () => {} },
      }),
    },
    storage: {
      store: (key, { initial } = {}) => {
        readKeys.push(key)
        if (key === "credential-death") {
          const deathsState = deaths ?? {}
          return [deathsState, async () => {}]
        }
        // The sidebar collapse store (src/tui-usage.tsx): the durable state
        // registerUsageSurfaces creates in every TUI instance, before any
        // zero-account decision - the same async mutator shape as the update
        // store's fake.
        if (key === "usage-sidebar-collapsed") {
          const collapse = { ...initial }
          return [collapse, async (mutation) => void mutation(collapse)]
        }
        // The two usage-visibility settings (the toggle commands' durable
        // keys): read at every registration to decide which surfaces claim.
        if (key === "sidebar-usage-visible" || key === "statusbar-usage-visible") {
          const visibility = { ...initial }
          return [visibility, async () => {}]
        }
        assert.equal(key, "update", "the tui part stores the update state under the documented key")
        if (current.lastCheck === undefined) current = { ...initial }
        return [current, async (mutation) => void mutation(current)]
      },
      memory: (_key, { initial }) => [{ ...initial }, () => {}],
    },
    ui: { toast: { show: (entry) => toasts.push(entry) } },
  }
  return { context, readKeys, toasts, state: () => current }
}

test("tui toasts once when an update is available, then stamps the notify gate", async () => {
  _setLatestFetcher(async () => "9.9.9")
  try {
    const { context, toasts, state } = fakeContext({ options: {} })
    await tui.setup(context)
    // setup is fire-and-forget; give the check a moment to settle.
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(toasts.length, 1, "exactly one toast for an available update")
    assert.ok(toasts[0].message.includes("9.9.9"), "the toast names the new version")
    assert.ok(toasts[0].message.includes("opencode plugin update"), "the toast carries the upgrade command")
    assert.ok(
      toasts[0].message.includes("opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest"),
      "the toast offers the rolling-latest switch",
    )
    assert.ok(state().lastNotifiedAt > 0, "the notify gate is stamped after the toast")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("tui stays silent while the 30-day notify gate is closed", async () => {
  _setLatestFetcher(async () => "9.9.9")
  try {
    const now = Date.now()
    const { context, toasts } = fakeContext({
      options: {},
      state: { available: "9.9.9", lastCheck: now, lastNotifiedAt: now },
    })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(toasts.length, 0, "a toast inside the 30-day window must not repeat")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("the updateCheck option silences the tui part entirely", async () => {
  let fetches = 0
  _setLatestFetcher(async () => {
    fetches++
    return "9.9.9"
  })
  try {
    const { context, toasts } = fakeContext({ options: { updateCheck: false } })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(fetches, 0, "the kill switch must gate the registry request")
    assert.equal(toasts.length, 0)
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("tui stays silent when the registry reports the installed version", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts } = fakeContext({ options: {} })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(toasts.length, 0, "no toast when up to date")
  } finally {
    _setLatestFetcher(undefined)
  }
})

// Credential-death surfacing: the setup reads the shared "credential-death"
// store (per-account { id, name, at, lastNotifiedAt }) once at setup time and
// toasts ONE reauthentication toast per never-notified death, gated by the
// credentialToast option (default true).

const DEATH_ENTRY = { id: "mistral-vibe-alpha", name: "Alpha", at: 1700000000000 }
const CREDENTIAL_DEATH_TITLE = 'opencode-mistral-vibe: account "Alpha" needs reauthentication'
const CREDENTIAL_DEATH_MESSAGE =
  'The Vibe credential for account "Alpha" is dead (Platform credential is reauthentication_required). ' +
  'Run /opencode-mistral-vibe:accounts login Alpha in OpenCode to sign in again, then reconnect "Alpha" in /connect.'

const deathToasts = (toasts) => toasts.filter((toast) => toast.title === CREDENTIAL_DEATH_TITLE)

test("tui toasts one credential death at setup when the death was never notified", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeContext({
      options: {},
      deaths: { "mistral-vibe-alpha": { ...DEATH_ENTRY } },
    })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(readKeys.includes("credential-death"), "setup reads the credential-death store")
    const credentialToasts = deathToasts(toasts)
    assert.equal(credentialToasts.length, 1, "exactly one credential-death toast")
    assert.equal(credentialToasts[0].title, CREDENTIAL_DEATH_TITLE)
    assert.equal(credentialToasts[0].message, CREDENTIAL_DEATH_MESSAGE)
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("tui stays silent for a credential death that was already notified", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeContext({
      options: {},
      deaths: { "mistral-vibe-alpha": { ...DEATH_ENTRY, lastNotifiedAt: 1700000001000 } },
    })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(readKeys.includes("credential-death"), "setup still reads the credential-death store")
    assert.equal(deathToasts(toasts).length, 0, "a notified death must not repeat its toast")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("tui shows no credential toast when no death is recorded", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeContext({ options: {} })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.ok(readKeys.includes("credential-death"), "setup reads the credential-death store")
    assert.equal(deathToasts(toasts).length, 0, "no toast without a recorded death")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("the credentialToast option silences the credential-death check entirely", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeContext({
      options: { credentialToast: false },
      deaths: { "mistral-vibe-alpha": { ...DEATH_ENTRY } },
    })
    await tui.setup(context)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(
      readKeys.includes("credential-death"),
      false,
      "the option must gate the whole check, the store read included",
    )
    assert.equal(deathToasts(toasts).length, 0, "no credential toast when the option is off")
  } finally {
    _setLatestFetcher(undefined)
  }
})
