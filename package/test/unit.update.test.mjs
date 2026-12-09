import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  checkUpdate,
  newerVersion,
  shouldNotify,
  pluginVersion,
  versionReport,
  DAY_MS,
  NOTIFY_MS,
} from "../src/update.ts"

// Surface-agnostic update telemetry: the 24h check gate, the semver
// comparison, silent failure on every error path, the 30-day notify gate
// and the updateCheck kill switch. All dependencies are injectable, so
// every case runs offline and deterministically (no wall clock, no network).

const state = (over = {}) => ({ lastCheck: 0, ...over })

function deps(over = {}) {
  const calls = { fetches: 0, writes: [] }
  return {
    calls,
    deps: {
      now: () => 100 * DAY_MS, // far past any lastCheck: the 24h gate opens
      fetchLatest: async () => {
        calls.fetches++
        return "9.9.9"
      },
      read: async () => undefined,
      write: async (value) => calls.writes.push(value),
      ...over,
    },
  }
}

test("newerVersion returns the latest only when it is strictly newer", () => {
  assert.equal(newerVersion("0.4.0", "0.4.1"), "0.4.1")
  assert.equal(newerVersion("0.4.0", "0.5.0"), "0.5.0")
  assert.equal(newerVersion("0.4.0", "1.0.0"), "1.0.0")
  assert.equal(newerVersion("0.4.0", "0.4.0"), undefined)
  assert.equal(newerVersion("0.4.1", "0.4.0"), undefined)
  assert.equal(newerVersion("0.4.0", "not-a-version"), undefined)
  assert.equal(newerVersion("not-a-version", "0.5.0"), undefined)
})

test("checkUpdate with updateCheck=false never fetches and never writes", async () => {
  const { calls, deps: d } = deps()
  const result = await checkUpdate("0.4.0", false, d)
  assert.equal(calls.fetches, 0, "the kill switch must gate the registry request")
  assert.equal(calls.writes.length, 0, "the kill switch must not persist anything")
  assert.equal(result.available, undefined)
})

test("checkUpdate fetches and stores when the 24h gate is open", async () => {
  const { calls, deps: d } = deps()
  const result = await checkUpdate("0.4.0", true, d)
  assert.equal(calls.fetches, 1)
  assert.equal(result.available, "9.9.9")
  assert.equal(calls.writes.length, 1)
  assert.equal(calls.writes[0].available, "9.9.9")
  assert.equal(calls.writes[0].lastCheck, 100 * DAY_MS)
})

test("checkUpdate skips the fetch while the 24h gate is closed", async () => {
  const { calls, deps: d } = deps({
    read: async () => state({ lastCheck: 100 * DAY_MS - DAY_MS + 60_000, available: "0.5.0" }),
  })
  const result = await checkUpdate("0.4.0", true, d)
  assert.equal(calls.fetches, 0, "a recent check must not trigger a new registry request")
  assert.equal(result.available, "0.5.0", "the stored value stays visible")
  assert.equal(calls.writes.length, 0)
})

test("checkUpdate re-checks when the 24h gate reopens", async () => {
  const { calls, deps: d } = deps({
    read: async () => state({ lastCheck: 1_000_000 - DAY_MS, available: "0.5.0" }),
  })
  await checkUpdate("0.4.0", true, d)
  assert.equal(calls.fetches, 1)
})

test("checkUpdate is silent when the registry fetch fails", async () => {
  const { calls, deps: d } = deps({
    fetchLatest: () => Promise.reject(new Error("network down")),
    read: async () => state({ lastCheck: 0, available: "0.5.0" }),
  })
  const result = await checkUpdate("0.4.0", true, d)
  assert.equal(result.available, undefined, "a failed check must not fabricate an available update")
  assert.equal(result.lastCheck, 100 * DAY_MS, "the request budget is still consumed")
  assert.equal(calls.writes.length, 1)
})

test("checkUpdate keeps the gates closed when the registry reports the same version", async () => {
  const { deps: d } = deps()
  const result = await checkUpdate("9.9.9", true, d)
  assert.equal(result.available, undefined)
})

test("checkUpdate survives a failing write without throwing", async () => {
  const { deps: d } = deps({ write: () => Promise.reject(new Error("disk full")) })
  const result = await checkUpdate("0.4.0", true, d)
  assert.equal(result.available, "9.9.9", "the in-memory result still reflects the fetch")
})

test("shouldNotify: no available update never notifies", () => {
  assert.equal(shouldNotify(state({ lastNotifiedAt: 0 }), 1_000_000), false)
})

test("shouldNotify: a fresh update notifies once, then is silent inside 30 days", () => {
  const fresh = state({ available: "0.5.0" })
  assert.equal(shouldNotify(fresh, 1_000_000), true, "never notified -> notify")
  const justNotified = state({ available: "0.5.0", lastNotifiedAt: 1_000_000 - 10 * DAY_MS })
  assert.equal(shouldNotify(justNotified, 1_000_000), false, "10 days after the last toast -> silent")
  const oldNotice = state({ available: "0.5.0", lastNotifiedAt: 1_000_000 - NOTIFY_MS })
  assert.equal(shouldNotify(oldNotice, 1_000_000), true, "30 days after the last toast -> notify again")
})

test("pluginVersion reads the package version", () => {
  const version = pluginVersion()
  assert.match(version, /^\d+\.\d+\.\d+$/, `expected a semver version, got: ${version}`)
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"))
  assert.equal(version, pkg.version)
})

test("versionReport: an available update names both versions and the upgrade command", async () => {
  const { _setLatestFetcher } = await import("../src/update.ts")
  _setLatestFetcher(async () => "0.5.0")
  try {
    const report = await versionReport("0.4.0")
    assert.ok(report.includes("0.4.0"), "the installed version must be named")
    assert.ok(report.includes("0.5.0"), "the latest version must be named")
    assert.ok(report.includes("opencode plugin update"), "the upgrade command must be included")
    assert.ok(
      report.includes("opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest"),
      "the rolling-latest switch must be offered",
    )
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("versionReport: up to date says so", async () => {
  const { _setLatestFetcher } = await import("../src/update.ts")
  _setLatestFetcher(async () => "0.4.0")
  try {
    const report = await versionReport("0.4.0")
    assert.ok(report.includes("up to date"), `expected an up-to-date note, got: ${report}`)
  } finally {
    _setLatestFetcher(undefined)
  }
})

test("versionReport: a failed fetch stays honest without looking like an error", async () => {
  const { _setLatestFetcher } = await import("../src/update.ts")
  _setLatestFetcher(() => Promise.reject(new Error("network down")))
  try {
    const report = await versionReport("0.4.0")
    assert.ok(report.includes("0.4.0"))
    assert.ok(report.includes("unknown"), `the unreachable registry must be named, got: ${report}`)
  } finally {
    _setLatestFetcher(undefined)
  }
})
