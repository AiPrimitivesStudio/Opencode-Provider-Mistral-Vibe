import assert from "node:assert/strict"
import { test } from "node:test"
import gui from "../src/gui.ts"
import { _setLatestFetcher } from "../src/update.ts"

// The GUI part (the ./gui-experimental bundle): the same gated check as the
// TUI part, displayed as a desktop toast with an Upgrade action. The fake
// context stands in for the GUI plugin context (schema store + toast + links).

function fakeGui({ options, state, deaths } = {}) {
  const toasts = []
  const opened = []
  const readKeys = []
  let current = state
  const context = {
    options,
    storage: {
      store: (key, { initial } = {}) => {
        readKeys.push(key)
        if (key === "credential-death") {
          const deathsState = deaths ?? {}
          return {
            get value() {
              return deathsState
            },
            set() {},
            update() {},
          }
        }
        assert.equal(key, "update", "the gui part stores the update state under the documented key")
        if (current === undefined) current = { ...initial }
        return {
          get value() {
            return current
          },
          set: (value) => {
            current = value
          },
          update: (mutate) => {
            const draft = { ...current }
            mutate(draft)
            current = draft
          },
        }
      },
    },
    toast: { show: (entry) => toasts.push(entry) },
    system: { openExternal: (url) => opened.push(url) },
    links: { open: (link) => (opened.push(link.href), true) },
  }
  return { context, toasts, opened, readKeys, state: () => current }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

test("gui toasts with an Upgrade action when an update is available, then stamps the gate", async () => {
  _setLatestFetcher(async () => "9.9.9")
  try {
    const { context, toasts, opened, state } = fakeGui({ options: {} })
    gui.setup(context)
    await settle()
    assert.equal(toasts.length, 1, "exactly one toast for an available update")
    assert.ok(toasts[0].title.includes("update available"), "the toast titles the update")
    assert.ok(toasts[0].description.includes("9.9.9"), "the description names the new version")
    assert.ok(toasts[0].description.includes("opencode plugin update"), "the description carries the upgrade command")
    assert.ok(
      toasts[0].description.includes("opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest"),
      "the description offers the rolling-latest switch",
    )
    const action = toasts[0].actions?.find((entry) => entry.label === "Upgrade")
    assert.ok(action, "the toast carries an Upgrade action")
    action.run()
    assert.ok(
      opened.includes("https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/releases"),
      "the Upgrade action opens the releases page",
    )
    assert.ok(state().lastNotifiedAt > 0, "the notify gate is stamped after the toast")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("gui stays silent while the 30-day notify gate is closed", async () => {
  _setLatestFetcher(async () => "9.9.9")
  try {
    const now = Date.now()
    const { context, toasts } = fakeGui({
      options: {},
      state: { available: "9.9.9", lastCheck: now, lastNotifiedAt: now },
    })
    gui.setup(context)
    await settle()
    assert.equal(toasts.length, 0, "a toast inside the 30-day window must not repeat")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("the updateCheck option silences the gui part entirely", async () => {
  let fetches = 0
  _setLatestFetcher(async () => {
    fetches++
    return "9.9.9"
  })
  try {
    const { context, toasts } = fakeGui({ options: { updateCheck: false } })
    gui.setup(context)
    await settle()
    assert.equal(fetches, 0, "the kill switch must gate the registry request")
    assert.equal(toasts.length, 0)
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("gui stays silent when the registry reports the installed version", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts } = fakeGui({ options: {} })
    gui.setup(context)
    await settle()
    assert.equal(toasts.length, 0, "no toast when up to date")
  } finally {
    _setLatestFetcher(undefined)
  }
})

// Credential-death surfacing: the gui setup reads the shared "credential-death" store (per-account entries of { id, name, at, lastNotifiedAt }) once at setup time and toasts one desktop reauthentication toast with a Login action per never-notified death, gated by the credentialToast option (default true).

const DEATH_ENTRY = { id: "mistral-vibe-alpha", name: "Alpha", at: 1700000000000 }
const CREDENTIAL_DEATH_TITLE = 'opencode-mistral-vibe: account "Alpha" needs reauthentication'
const CREDENTIAL_DEATH_MESSAGE =
  'The Vibe credential for account "Alpha" is dead (Platform credential is reauthentication_required). ' +
  'Run /opencode-mistral-vibe:accounts login Alpha in OpenCode to sign in again, then reconnect "Alpha" in /connect.'

const deathToasts = (toasts) => toasts.filter((toast) => toast.title === CREDENTIAL_DEATH_TITLE)

test("gui toasts one credential death with a Login action when never notified", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeGui({
      options: {},
      deaths: { "mistral-vibe-alpha": { ...DEATH_ENTRY } },
    })
    gui.setup(context)
    await settle()
    assert.ok(readKeys.includes("credential-death"), "setup reads the credential-death store")
    const credentialToasts = deathToasts(toasts)
    assert.equal(credentialToasts.length, 1, "exactly one credential-death toast")
    assert.equal(credentialToasts[0].title, CREDENTIAL_DEATH_TITLE)
    assert.equal(credentialToasts[0].description, CREDENTIAL_DEATH_MESSAGE)
    const action = credentialToasts[0].actions?.find((entry) => entry.label === "Login")
    assert.ok(action, "the toast carries a Login action")
    assert.equal(typeof action.run, "function", "the Login action is runnable")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("gui stays silent for a credential death that was already notified", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeGui({
      options: {},
      deaths: { "mistral-vibe-alpha": { ...DEATH_ENTRY, lastNotifiedAt: 1700000001000 } },
    })
    gui.setup(context)
    await settle()
    assert.ok(readKeys.includes("credential-death"), "setup still reads the credential-death store")
    assert.equal(deathToasts(toasts).length, 0, "a notified death must not repeat its toast")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("gui shows no credential toast when no death is recorded", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeGui({ options: {} })
    gui.setup(context)
    await settle()
    assert.ok(readKeys.includes("credential-death"), "setup reads the credential-death store")
    assert.equal(deathToasts(toasts).length, 0, "no toast without a recorded death")
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("the credentialToast option silences the gui credential-death check entirely", async () => {
  const { pluginVersion } = await import("../src/update.ts")
  _setLatestFetcher(async () => pluginVersion())
  try {
    const { context, toasts, readKeys } = fakeGui({
      options: { credentialToast: false },
      deaths: { "mistral-vibe-alpha": { ...DEATH_ENTRY } },
    })
    gui.setup(context)
    await settle()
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
