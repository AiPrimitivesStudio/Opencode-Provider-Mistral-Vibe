import assert from "node:assert/strict"
import { test } from "node:test"
import tui from "../src/tui.ts"
import { _setLatestFetcher } from "../src/update.ts"

// The TUI part reads the plugin options, runs the gated check through the
// injectable fetch seam and shows at most one toast per 30-day window. The
// fake context stands in for the TUI plugin context (toast + durable store).

function fakeContext({ options, state = { lastCheck: 0 } } = {}) {
  const toasts = []
  let current = { ...state }
  const context = {
    options,
    storage: {
      store: (key, { initial }) => {
        assert.equal(key, "update", "the tui part stores under the documented key")
        if (current.lastCheck === undefined) current = { ...initial }
        return [current, async (mutation) => void mutation(current)]
      },
    },
    ui: { toast: { show: (entry) => toasts.push(entry) } },
  }
  return { context, toasts, state: () => current }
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
