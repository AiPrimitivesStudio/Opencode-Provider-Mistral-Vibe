import assert from "node:assert/strict"
import { test } from "node:test"
import gui from "../src/gui.ts"
import { _setLatestFetcher } from "../src/update.ts"

// The GUI part (the ./gui-experimental bundle): the same gated check as the
// TUI part, displayed as a desktop toast with an Upgrade action. The fake
// context stands in for the GUI plugin context (schema store + toast + links).

function fakeGui({ options, state } = {}) {
  const toasts = []
  const opened = []
  let current = state
  const context = {
    options,
    storage: {
      store: (key, { initial }) => {
        assert.equal(key, "update", "the gui part stores under the documented key")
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
  return { context, toasts, opened, state: () => current }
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
