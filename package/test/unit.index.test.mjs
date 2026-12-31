import assert from "node:assert/strict"
import { test } from "node:test"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { poll, sleep } from "./helpers.mjs"

// setup() is driven with a mocked opencode context; the bridge probe runs
// against the scripted fake bridge so refresh() is exercised end to end.
delete process.env.FAKE_BRIDGE_SCENARIO

const { vibePython } = await import("./helpers.mjs")
const { resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")
const { configure } = await import("@aiprimitivesstudio/mistral-vibe-runtime/process")
configure({
  bridge: fileURLToPath(new URL("./fixtures/fake-bridge.py", import.meta.url)),
  config: resolveConfig({ python: vibePython() }),
})

const { default: plugin, _setSealHeal } = await import("../src/index.ts")
const { _setSealingKeyDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
// Every setup() in this suite heals each account's store before probing it.
// The DEFAULT heal reads and writes real stores under ~/.vibe, so the suite
// pins a no-op one here (test portability: no unit test ever touches the real
// stores). The "the default repair is the runtime's sealing-key heal" test
// restores the real heal against the runtime's own fs seam instead.
_setSealHeal(async () => ({ status: "no-store" }))
const { autoState, recordBudget, resetAutoState } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
const { REQUIRED_VIBE_VERSION } = await import("@aiprimitivesstudio/mistral-vibe-runtime/runtime")

// The pin and its gate line are DERIVED from the runtime (never a second stale
// hardcode): a pin move cannot leave the rendered assertions behind again.
const PIN = REQUIRED_VIBE_VERSION
const GATE = `${PIN.split(".").slice(0, 2).join(".")}.x`

function mockContext({ workspaceID, saved, connection, options, projectDirectory } = {}) {
  const calls = {
    storageSet: [],
    status: [],
    reloads: 0,
    hooks: [],
    commands: [],
    prompts: [],
    providerAdd: null,
    adds: [],
    integrationUpdate: null,
    // Every integration update in order (integrationUpdate keeps only the
    // last; multi-account assertions need the whole set).
    integrationUpdates: [],
    methodUpdate: null,
    // The rpc domain recorder: every register call's definition and handlers.
    rpcRegistrations: [],
    // Every events.emit call on every registration, in order.
    rpcEmits: [],
  }
  const queue = []
  const makeEditor = () => ({
    add: (entry) => {
      calls.providerAdd = entry
      calls.adds.push(entry)
    },
  })
  let transform
  // The credential-death store is STATEFUL in the mock: clearDeath reads the
  // recorded death before clearing, so a get that answers undefined for the
  // key would turn every clear into a no-op (the exact fidelity gap the
  // healthy-probe test exists to catch).
  let credentialDeathStore
  // The usage-snapshot durable copy is STATEFUL in the mock like the
  // credential-death store: the publish writes it, the cold-start fallback
  // in the registered snapshot handler reads it back.
  let usageSnapshotStore
  // The two usage-visibility settings are STATEFUL too: the toggle commands
  // read their own previous write back, so a get that answers undefined for
  // the keys would turn every toggle into hide (never show again).
  const visibilityStores = {}
  const ctx = {
    location: {
      workspaceID,
      project: { directory: projectDirectory ?? join(tmpdir(), "opencode-mock-project") },
    },
    options: options ?? { python: vibePython() },
    storage: {
      // "update" carries a recent lastCheck: the 24h gate stays closed in
      // tests, keeping the suite hermetic (no real registry fetch). Catalog
      // keys are per-account (catalog:<providerId>).
      get: async (key) =>
        key.startsWith("catalog")
          ? saved
          : key === "update"
            ? { lastCheck: Date.now() }
            : key === "credential-death"
              ? credentialDeathStore
              : key === "usage-snapshot"
                ? usageSnapshotStore
                : key === "sidebar-usage-visible" || key === "statusbar-usage-visible"
                  ? visibilityStores[key]
                  : undefined,
      set: async (key, value) => {
        if (key === "credential-death") credentialDeathStore = value
        if (key === "usage-snapshot") usageSnapshotStore = value
        if (key === "sidebar-usage-visible" || key === "statusbar-usage-visible") visibilityStores[key] = value
        calls.storageSet.push({ key, value })
      },
    },
    rpc: {
      register: async (definition, handlers) => {
        calls.rpcRegistrations.push({ definition, handlers })
        return {
          events: {
            emit: async (name, data) => {
              calls.rpcEmits.push({ name, data })
            },
          },
        }
      },
    },
    provider: {
      transform: async (editor) => {
        transform = editor
        editor(makeEditor())
      },
      reload: async () => {
        calls.reloads++
        if (transform) transform(makeEditor())
      },
    },
    integration: {
      transform: async (editor) =>
        editor({
          update: (id, update) => {
            const target = {}
            update(target)
            calls.integrationUpdate = { id, target }
            calls.integrationUpdates.push({ id, target })
          },
          method: { update: (entry) => (calls.methodUpdate = entry) },
        }),
      connection: {
        active: async () => connection,
        status: async (entry) => calls.status.push(entry),
      },
    },
    aisdk: { hook: async (kind, hook, options) => calls.hooks.push({ kind, hook, options }) },
    command: {
      transform: async (apply) => apply({ add: (definition) => calls.commands.push(definition) }),
      reload: async () => {},
    },
    session: {
      prompt: async (args) => calls.prompts.push(args),
    },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (queue.length) yield queue.shift()
            else await new Promise((resolve) => setTimeout(resolve, 10))
          }
        },
      }),
    },
    queue,
    calls,
  }
  return ctx
}

const CONNECTION = { id: "cred_test" }

test("setup skips entirely inside a workspace instance", async () => {
  const ctx = mockContext({ workspaceID: "ws_1" })
  const teardown = await plugin.setup(ctx)
  assert.equal(teardown, undefined)
  assert.equal(ctx.calls.hooks.length, 0)
})

test("setup registers the provider, integration and sdk hook, then refreshes", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(ctx.calls.providerAdd.info.name, "Mistral Vibe")
    assert.equal(ctx.calls.integrationUpdate.id, "mistral-vibe")
    // Every card reads as an ACCOUNT of the one provider (connect.md decision).
    assert.equal(ctx.calls.integrationUpdate.target.name, "Mistral Vibe · Mistral Vibe")
    assert.equal(ctx.calls.methodUpdate.integrationID, "mistral-vibe")
    assert.equal(ctx.calls.hooks.length, 1)
    // The startup refresh is fire-and-forget: the probe lands shortly after
    // setup() settles, so poll for its reload instead of assuming it ran.
    await poll(() => ctx.calls.reloads >= 1, { timeoutMs: 10_000, intervalMs: 25, label: "the startup refresh" })
    assert.ok(
      ctx.calls.providerAdd.models.some((model) => model.id === "mistral-vibe/fake-model"),
      "after the probe refreshes, the registered models must come from the bridge catalog under the account's namespace",
    )
    assert.equal(ctx.calls.reloads, 1, "the startup refresh must reload the provider exactly once")
    assert.ok(ctx.calls.status.length >= 1, "refresh must report connection status")
    assert.equal(ctx.calls.status.at(-1).status, undefined, "authenticated catalog must clear needs_auth")
    assert.ok(
      ctx.calls.storageSet.some((entry) => entry.key === "catalog:mistral-vibe"),
      "the catalog is stored under the account-scoped key",
    )
  } finally {
    await teardown()
  }
})

test("a stored catalog is used until the probe replaces it", async () => {
  const saved = {
    type: "catalog",
    version: "3.1.3",
    source: "cache",
    models: [
      { id: "saved-model", name: "Saved", context: 5, output: 5, images: false, efforts: [], authenticated: true },
    ],
  }
  const ctx = mockContext({
    saved,
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.ok(
      ctx.calls.adds[0].models.some((model) => model.id === "mistral-vibe/saved-model"),
      "the stored catalog must register first, under the account's namespace",
    )
  } finally {
    await teardown()
  }
})

test("an unreadable stored catalog falls back to an empty one", async () => {
  const ctx = mockContext({
    saved: { nonsense: true },
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.deepEqual(ctx.calls.adds[0].models, [])
  } finally {
    await teardown()
  }
})

test("refresh marks the connection needs_auth when no model is authenticated", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "unauthenticated-catalog"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The startup refresh is fire-and-forget: the status flip lands shortly
    // after setup() settles, so poll for it.
    await poll(() => ctx.calls.status.some((entry) => entry.status !== undefined), {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "the needs_auth status",
    })
    assert.equal(ctx.calls.status.at(-1).status.status, "needs_auth")
    assert.match(ctx.calls.status.at(-1).status.message, /not logged in/)
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("needs_auth names the plugin's accounts login command and the account, never the binary", async () => {
  const root = join(tmpdir(), `vibe-hint-${process.pid}`)
  const dir = join(root, "3.1.3")
  const binDir = process.platform === "win32" ? "Scripts" : "bin"
  const exe = process.platform === "win32" ? "python.exe" : "python"
  const vibe = process.platform === "win32" ? "vibe.exe" : "vibe"
  mkdirSync(join(dir, binDir), { recursive: true })
  writeFileSync(join(dir, binDir, exe), "")
  writeFileSync(join(dir, "opencode-runtime.json"), JSON.stringify({ version: "3.1.3" }))
  const { configure: configureRuntime } = await import("@aiprimitivesstudio/mistral-vibe-runtime/runtime")
  configureRuntime({ base: root })
  process.env.FAKE_BRIDGE_SCENARIO = "unauthenticated-catalog"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.status.some((entry) => entry.status !== undefined), {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "the needs_auth status",
    })
    const message = ctx.calls.status.at(-1).status.message
    assert.match(message, /not logged in/)
    assert.ok(
      message.includes("/opencode-mistral-vibe:accounts login Mistral Vibe"),
      `the needs_auth message must name the accounts login command with the account, got: ${message}`,
    )
    assert.ok(
      !message.includes(join(dir, binDir, vibe)) && !message.includes("vibe --setup"),
      `the needs_auth message must not name the vibe binary, got: ${message}`,
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
    configureRuntime({ base: undefined })
    rmSync(root, { recursive: true, force: true })
  }
})

test("refresh surfaces bridge probe failures on the connection status", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "bridge-error"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.status.some((entry) => entry.status !== undefined), {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "the failure status",
    })
    assert.equal(ctx.calls.status.at(-1).status.status, "needs_auth")
    assert.equal(ctx.calls.status.at(-1).status.message, "boom from fake bridge")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the startup refresh repairs the account store before probing it", async () => {
  const healed = []
  _setSealHeal(async (target) => {
    healed.push(target)
    return { status: "present" }
  })
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.reloads >= 1, { timeoutMs: 10_000, intervalMs: 25, label: "the startup refresh" })
    assert.deepEqual(
      healed,
      [resolveConfig({ accounts: [{ name: "Mistral Vibe" }] }).accounts[0].credentials],
      "the refresh must heal the account's own store, before the probe",
    )
    assert.equal(ctx.calls.status.at(-1).status, undefined, "a repaired store leaves the connection healthy")
  } finally {
    await teardown()
    _setSealHeal(async () => ({ status: "no-store" }))
  }
})

test("a store repair failure surfaces its real cause and skips the probe", async () => {
  _setSealHeal(async () => {
    throw new Error("The keyring store could not be read: C:/tmp/file_keyring.gamma.json")
  })
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.status.some((entry) => entry.status !== undefined), {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "the repair failure status",
    })
    const status = ctx.calls.status.at(-1).status
    assert.equal(status.status, "needs_auth")
    assert.match(
      status.message,
      /could not be read: C:\/tmp\/file_keyring\.gamma\.json/,
      "the repair's real cause must reach the user verbatim (never a generic mask)",
    )
    assert.match(status.message, /accounts login Mistral Vibe/, "the failure must name the way out")
    assert.equal(ctx.calls.reloads, 0, "no probe may run against a store that could not be repaired")
  } finally {
    await teardown()
    _setSealHeal(async () => ({ status: "no-store" }))
  }
})

test("the default repair is the runtime's sealing-key heal", async () => {
  _setSealHeal(undefined)
  const probed = []
  _setSealingKeyDeps({
    exists: async (path) => {
      probed.push(path)
      return false
    },
  })
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.reloads >= 1, { timeoutMs: 10_000, intervalMs: 25, label: "the startup refresh" })
    assert.deepEqual(
      probed,
      [resolveConfig({ accounts: [{ name: "Mistral Vibe" }] }).accounts[0].credentials],
      "the default heal must be ensureSealingKey, aimed at the account's own store",
    )
  } finally {
    await teardown()
    _setSealingKeyDeps(undefined)
    _setSealHeal(async () => ({ status: "no-store" }))
  }
})

test("refresh runs again when the credential is switched", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The startup refresh is fire-and-forget: wait for its landing before
    // taking the baseline, so the counts isolate the switch refresh.
    await poll(() => ctx.calls.reloads >= 1, { timeoutMs: 10_000, intervalMs: 25, label: "the startup refresh" })
    const reloads = ctx.calls.reloads
    ctx.queue.push({ type: "credential.switched", data: { integrationID: "mistral-vibe" } })
    await poll(() => ctx.calls.reloads === reloads + 1, {
      timeoutMs: 5000,
      intervalMs: 25,
      label: "matching switch refresh",
    })
    const settled = ctx.calls.reloads
    ctx.queue.push({ type: "credential.switched", data: { integrationID: "someone-else" } })
    await poll(() => ctx.queue.length === 0, {
      timeoutMs: 5000,
      intervalMs: 25,
      label: "foreign switch consumption",
    })
    // The event was consumed and ignored; a refresh takes well over one
    // iterator tick (10ms), so a quiet window proves no probe started.
    await sleep(150)
    assert.equal(ctx.calls.reloads, settled, "a foreign switch must be ignored")
  } finally {
    await teardown()
  }
})

test("refresh failures log the real error message", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  const logged = []
  const originalError = console.error
  console.error = (...args) => logged.push(args.map((value) => String(value)).join(" "))
  try {
    ctx.storage.set = async () => {
      throw new Error("storage exploded")
    }
    ctx.queue.push({ type: "credential.switched", data: { integrationID: "mistral-vibe" } })
    const deadline = Date.now() + 5000
    while (!logged.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.ok(
      logged.some((line) => line.includes("storage exploded")),
      `the real cause must be logged, got: ${JSON.stringify(logged)}`,
    )
  } finally {
    console.error = originalError
    await teardown()
  }
})

test("registered models carry bridge-fetched live costs, filtered effort variants and hidden handling", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The startup refresh is fire-and-forget: the priced fixture models come
    // from the probe's reload, so wait for it before reading providerAdd.
    await poll(() => ctx.calls.reloads >= 1, { timeoutMs: 10_000, intervalMs: 25, label: "the startup refresh" })
    const models = ctx.calls.providerAdd.models
    // ALL-NAMED: every registered id carries the account's slug namespace.
    const priced = models.find((model) => model.id === "mistral-vibe/zai-glm-5-3-flash")
    assert.ok(priced, "the priced fixture model must be registered")
    assert.equal(priced.cost.length, 1, "a model with a bridge-fetched price must report a cost")
    assert.equal(priced.cost[0].input, 0.15, "the cost comes from the catalog event's live price, not a static table")
    assert.deepEqual(
      priced.variants.map((variant) => variant.settings.effort),
      ["low", "high"],
    )
    const filtered = models.find((model) => model.id === "mistral-vibe/deepseek-v4-1-flash-1017")
    assert.ok(filtered, "the fallback fixture model must be registered")
    assert.equal(filtered.cost.length, 1, "the deepseek fixture model carries its live price too")
    assert.equal(filtered.cost[0].input, 0.3)
    assert.deepEqual(
      filtered.variants.map((variant) => variant.settings.effort),
      ["low", "high"],
      "a refused effort level must be filtered from the offered variants",
    )
    const free = models.find((model) => model.id === "mistral-vibe/zai-glm-5-3-flash-vibe-free")
    assert.ok(free, "the free-tier fixture model must be registered")
    assert.equal(free.cost.length, 1, "the named free tier reports an explicit zero cost")
    assert.equal(free.cost[0].input, 0)
    const unpriced = models.find((model) => model.id === "mistral-vibe/fake-model")
    assert.ok(unpriced, "the unpriced fixture model must be registered")
    assert.equal(unpriced.cost.length, 0, "a model with no fetched price reports no cost (blank, never free)")
    const hidden = models.find((model) => model.id === "mistral-vibe/hidden-model")
    assert.ok(hidden, "the hidden fixture model must be registered")
    assert.equal(hidden.enabled, false, "a hidden model must be registered disabled")
    assert.equal(
      models.find((model) => model.id === "mistral-vibe/fake-model").enabled,
      true,
      "a non-hidden model must be registered enabled",
    )
  } finally {
    await teardown()
  }
})

test("concurrent refreshes are serialized so results cannot overwrite each other", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  let inFlight = 0
  let maxInFlight = 0
  const originalSet = ctx.storage.set
  // Only the refresh probes' CATALOG writes are this test's subject (the
  // usage-snapshot publish is a different, separately pinned surface).
  ctx.storage.set = async (key, value) => {
    if (!key.startsWith("catalog:")) return originalSet(key, value)
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    try {
      await sleep(150)
      return await originalSet(key, value)
    } finally {
      inFlight--
    }
  }
  // A switch event landing during startup races the initial refresh; the two
  // probe results must never be applied out of order or concurrently.
  ctx.queue.push({ type: "credential.switched", data: { integrationID: "mistral-vibe" } })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.reloads >= 2, { timeoutMs: 10_000, intervalMs: 25, label: "both refreshes" })
    assert.equal(maxInFlight, 1, "refresh runs must be serialized, not overlapping")
  } finally {
    await teardown()
  }
})

test("setup() completes and registers while a bridge probe hangs (the startup refresh never blocks)", async () => {
  // The connect-startup fix (plan PO1): opencode exposes nothing until
  // setup() settles, so a startup refresh that AWAITS the per-account
  // bridge probes makes the plugin invisible for as long as they stall.
  // The fix makes those refreshes fire-and-forget; this test stalls every
  // probe (the hang scenario emits one event, then sleeps) and asserts
  // setup() still settles and registers the full surface from the
  // storage-backed catalogs alone.
  process.env.FAKE_BRIDGE_SCENARIO = "hang"
  const saved = {
    type: "catalog",
    version: "t",
    source: "cache",
    models: [
      { id: "stored-model", name: "Stored", context: 5, output: 5, images: false, efforts: [], authenticated: true },
    ],
  }
  const ctx = mockContext({
    saved,
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  let teardown
  const settled = plugin.setup(ctx)
  const outcome = await Promise.race([
    settled.then((fn) => {
      teardown = fn
      return "settled"
    }),
    sleep(5000).then(() => "timeout"),
  ])
  try {
    assert.notStrictEqual(
      outcome,
      "timeout",
      "setup() must settle without waiting for the per-account bridge probes (the hang scenario stalls them)",
    )
    // The plugin is fully visible from the STORAGE-BACKED catalogs: the one
    // provider (every account's namespaced models, no unprefixed ids), both
    // integrations and every command register before any probe lands.
    const ids = [...new Set(ctx.calls.adds.map((entry) => entry.info.id))]
    assert.deepEqual(ids, ["mistral-vibe"], "the one provider is registered")
    const first = ctx.calls.adds[0].models.map((model) => model.id)
    assert.ok(
      first.includes("a/stored-model"),
      "the A account's storage-backed model is registered under its namespace",
    )
    assert.ok(first.includes("b/stored-model"), "the named account's storage-backed model is namespaced")
    assert.ok(first.includes("auto/stored-model"), "the auto union is registered from the storage-backed catalog")
    assert.deepEqual(
      ctx.calls.integrationUpdates.map((entry) => entry.id).sort(),
      ["mistral-vibe-a", "mistral-vibe-b"],
      "both accounts' integrations are registered",
    )
    assert.equal(ctx.calls.commands.length, 9, "every command is registered")
  } finally {
    // GREEN: teardown aborts the hanging background probes immediately.
    // RED: setup has not settled yet - let the probes drain through their
    // own 30 s abort timeouts (serialized per account), then teardown so
    // the harness's event loop can exit instead of hanging the suite.
    if (teardown) await teardown()
    else await Promise.race([settled.then((fn) => fn()), sleep(75_000)])
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the sdk hook installs a VibeModel for the vibe package only", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const { hook } = ctx.calls.hooks[0]
    const foreign = { package: "other", sdk: {} }
    hook(foreign)
    assert.equal(foreign.sdk.languageModel, undefined, "foreign packages must be ignored")
    const ours = { package: "@opencode/vibe-agent", sdk: {} }
    hook(ours)
    assert.equal(typeof ours.sdk.languageModel, "function")
  } finally {
    await teardown()
  }
})

test("setup() resolves configuration from context.options - the only config path", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: "Z:/not-a-real/python.exe", accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The probe must run through the interpreter named in the plugin options:
    // the real spawn failure surfaces on the connection status.
    await poll(() => ctx.calls.status.at(-1)?.status?.status === "needs_auth", { timeoutMs: 20_000 })
    assert.match(
      ctx.calls.status.at(-1).status.message,
      /Cannot start the Mistral Vibe Python environment/,
      "the configured interpreter's failure must be the visible cause",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the opencode-mistral-vibe:version command steers the version report into the session", async () => {
  const { _setLatestFetcher } = await import("../src/update.ts")
  _setLatestFetcher(async () => "99.0.0")
  try {
    const ctx = mockContext({ connection: CONNECTION })
    const teardown = await plugin.setup(ctx)
    try {
      const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:version")
      assert.ok(command, "the version command must be registered under its full plugin-prefixed name")
      const invocation = {
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      }
      await command.execute(invocation)
      const steered = ctx.calls.prompts.at(-1)
      assert.ok(steered, "execute must steer a prompt into the session")
      assert.equal(steered.sessionID, "ses_test")
      assert.equal(steered.delivery, "steer")
      assert.ok(steered.text.includes("opencode-mistral-vibe"), "the report names the plugin")
      assert.ok(steered.text.includes("99.0.0"), "the report names the fetched latest version")
    } finally {
      await teardown()
      _setLatestFetcher(undefined)
    }
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- multi-account (plan-multi-account.md T4) ---

test("setup registers ONE provider with account-namespaced model ids and ONE hook", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: {
      python: vibePython(),
      accounts: [{ name: "Mistral Vibe" }, { name: "Alpha" }],
    },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // provider.reload() re-invokes the transform (the mock's reload runs the
    // editor again), so adds accumulate per refresh: the DISTINCT provider
    // set is the invariant - exactly ONE provider, no derived ones.
    const ids = [...new Set(ctx.calls.adds.map((entry) => entry.info.id))]
    assert.deepEqual(ids, ["mistral-vibe"])
    for (const entry of ctx.calls.adds) {
      assert.equal(entry.info.name, "Mistral Vibe", "the provider name is the constant display name")
      assert.equal(entry.info.package, "aisdk:@opencode/vibe-agent")
    }
    // The LAST registration (after the probes) carries every namespace: EVERY
    // account's models live under its slug namespace (all-named: no account
    // is ever unprefixed) with the (Account) label, and the auto union under
    // auto/. The startup refresh is fire-and-forget and each account's probe
    // lands independently, so wait for the SETTLED registration - one
    // carrying BOTH namespaces - instead of trusting adds.at(-1), which under
    // load can still be the first account's reload before Work's has landed
    // (the mid-state flake the T3 evidence run reproduced).
    const settled = await poll(
      () =>
        ctx.calls.adds.find(
          (entry) =>
            entry.models.some((model) => model.id === "mistral-vibe/fake-model") &&
            entry.models.some((model) => model.id === "alpha/fake-model"),
        ),
      {
        timeoutMs: 10_000,
        intervalMs: 25,
        label: "the settled two-namespace registration",
      },
    )
    const models = settled.models
    const own = models.find((model) => model.id === "mistral-vibe/fake-model")
    assert.ok(own, "the Mistral Vibe account's model is registered under its namespace")
    assert.equal(
      own.name,
      "Fake Model (Mistral Vibe)",
      "every account's models carry the (Account) label - there is no unlabeled default-name case",
    )
    assert.ok(
      !models.some((model) => model.id === "fake-model"),
      "no model id is ever unprefixed - every account is named",
    )
    const alpha = models.find((model) => model.id === "alpha/fake-model")
    assert.ok(alpha, "the named account's model is registered under its namespace")
    assert.equal(alpha.name, "Fake Model (Alpha)", "the namespaced model carries the (Account) label")
    const auto = models.find((model) => model.id === "auto/fake-model")
    assert.ok(auto, "the auto union is registered under the auto/ namespace")
    assert.equal(auto.name, "Fake Model (Auto)", "the auto model carries the (Auto) label")
    // exactly ONE sdk hook, scoped to the single provider
    assert.equal(ctx.calls.hooks.length, 1, "one sdk hook for the single provider")
    assert.equal(ctx.calls.hooks[0].options.providerID, "mistral-vibe")
    assert.equal(ctx.calls.integrationUpdate.id, "mistral-vibe-alpha", "the integration transform covers every account")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("each account's catalog is stored under its own key, never cross-written", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // Only the CATALOG writes are this test's subject (the usage-snapshot
    // publish is a different, separately pinned surface).
    await poll(() => ctx.calls.storageSet.filter((entry) => entry.key.startsWith("catalog:")).length >= 2, {
      timeoutMs: 20_000,
    })
    const keys = ctx.calls.storageSet
      .map((entry) => entry.key)
      .filter((key) => key.startsWith("catalog:"))
      .sort()
    assert.deepEqual(keys, ["catalog:mistral-vibe-a", "catalog:mistral-vibe-b"])
    const statuses = ctx.calls.status.map((entry) => entry.integrationID).sort()
    assert.deepEqual(statuses, ["mistral-vibe-a", "mistral-vibe-b"], "each account gets its own connection status")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the single hook routes each namespaced id to its account's bridge with the RAW model id", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(ctx.calls.hooks.length, 1, "exactly ONE sdk hook for the single provider")
    assert.equal(ctx.calls.hooks[0].options.providerID, "mistral-vibe")
    const { hook } = ctx.calls.hooks[0]
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    hook(event)
    // The env-echo scenario is the scripted executor: it answers with the
    // bridge environment's credential store, so each generate records the
    // (raw id, serving account) pair the hook dispatched.
    const generate = async (modelId) => {
      const model = event.sdk.languageModel(modelId)
      process.env.FAKE_BRIDGE_SCENARIO = "env-echo"
      try {
        const result = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
        return { rawId: model.modelId, store: result.content.find((part) => part.type === "text")?.text }
      } finally {
        delete process.env.FAKE_BRIDGE_SCENARIO
      }
    }
    const a = await generate("a/zai-glm-5-3-flash")
    assert.equal(a.rawId, "zai-glm-5-3-flash", "the namespaced id is stripped to the raw id")
    assert.ok(
      a.store?.includes("file_keyring.a.json"),
      `the a/ namespace serves through A's own credential store, got: ${a.store}`,
    )
    const named = await generate("b/zai-glm-5-3-flash")
    assert.equal(named.rawId, "zai-glm-5-3-flash", "the namespaced id is stripped to the raw id")
    assert.ok(
      named.store?.includes("file_keyring.b.json"),
      `the b/ namespace serves through B's own credential store, got: ${named.store}`,
    )
    await assert.rejects(
      generate("zai-glm-5-3-flash"),
      (error) => error.message.includes("has no account namespace") && error.message.includes("every account is named"),
      "an unprefixed reference is a loud error - there is no main account to fall back to",
    )
    await assert.rejects(
      generate("weird/zai-glm-5-3-flash"),
      (error) =>
        error.message.includes('names the unknown account namespace "weird"') && error.message.includes("a, b"),
      "an unknown namespace head is a loud error naming the configured namespaces - never a fallback to an account",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the derived auto provider (plan-auto-provider.md T5) ---

test("the two-account config registers the deduped authenticated auto union under the auto/ namespace", async () => {
  const savedA = {
    type: "catalog",
    version: "t",
    source: "cache",
    models: [
      { id: "shared-model", name: "Shared", context: 5, output: 5, images: false, efforts: [], authenticated: true },
      { id: "only-a-model", name: "Only A", context: 5, output: 5, images: false, efforts: [], authenticated: true },
    ],
  }
  const savedB = {
    type: "catalog",
    version: "t",
    source: "cache",
    models: [
      { id: "shared-model", name: "Shared", context: 5, output: 5, images: false, efforts: [], authenticated: true },
      { id: "unauth-model", name: "Unauth", context: 5, output: 5, images: false, efforts: [], authenticated: false },
    ],
  }
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  ctx.storage.get = async (key) =>
    key === "catalog:mistral-vibe-a"
      ? savedA
      : key === "catalog:mistral-vibe-b"
        ? savedB
        : key === "update"
          ? { lastCheck: Date.now() }
          : undefined
  const teardown = await plugin.setup(ctx)
  try {
    // ONE provider on every reload; no derived providers ever appear. The
    // startup refresh is fire-and-forget: wait for both accounts' probe
    // reloads (the initial registration plus one per account) before reading
    // the recomputed union.
    await poll(() => ctx.calls.adds.length >= 3, {
      timeoutMs: 20_000,
      intervalMs: 25,
      label: "both probes' re-registrations",
    })
    const distinctIds = [...new Set(ctx.calls.adds.map((entry) => entry.info.id))]
    assert.deepEqual(distinctIds, ["mistral-vibe"])
    assert.ok(ctx.calls.adds.length >= 2, "the provider is re-registered on every reload")
    const first = ctx.calls.adds[0]
    assert.equal(first.info.name, "Mistral Vibe")
    assert.equal(first.info.package, "aisdk:@opencode/vibe-agent")
    const ids = (entry) => entry.models.map((model) => model.id)
    // Config order A then B, first-wins dedupe by model id, authenticated
    // entries only: shared-model and only-a-model join the union from A,
    // B's duplicate copy and the unauthenticated model do not.
    assert.deepEqual(
      first.models.filter((model) => model.id.startsWith("auto/")).map((model) => model.id),
      ["auto/shared-model", "auto/only-a-model"],
    )
    assert.equal(
      first.models.find((model) => model.id === "auto/shared-model").name,
      "Shared (Auto)",
      "the auto union carries the (Auto) label",
    )
    // A is configured first: its ids live under the a/ namespace like every
    // account's (all-named). B is namespaced under its slug - including its
    // unauthenticated model (only the auto union filters on authenticated).
    assert.ok(
      ids(first).includes("a/shared-model") && ids(first).includes("a/only-a-model"),
      "A's ids are namespaced under a/",
    )
    assert.ok(ids(first).includes("b/shared-model"), "B's models are registered under its namespace")
    assert.ok(ids(first).includes("b/unauth-model"), "B's unauthenticated model still registers under its namespace")
    assert.equal(
      first.models.find((model) => model.id === "a/shared-model").name,
      "Shared (A)",
      "every account's model carries the (Account) label",
    )
    // The union recomputes on every reload - no separate storage: after the
    // probe refresh the saved-only model is gone and the probe catalog is in.
    const refreshed = ctx.calls.adds.at(-1)
    assert.ok(
      refreshed.models.some((model) => model.id === "auto/fake-model"),
      "the probe catalog feeds the union",
    )
    assert.ok(!refreshed.models.some((model) => model.id === "auto/only-a-model"), "no stale union survives a reload")
    const shared = refreshed.models.find((model) => model.id === "auto/zai-glm-5-3-flash")
    assert.equal(shared.cost[0].input, 0.15, "the union's models carry the shared per-model mapping")
    // The auto route rides the ONE provider hook - no separate auto hook.
    assert.equal(ctx.calls.hooks.length, 1, "exactly one sdk hook serves the auto route too")
    assert.equal(ctx.calls.hooks[0].options.providerID, "mistral-vibe")
    assert.equal(ctx.calls.hooks[0].kind, "sdk")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the single-account config registers no auto/ namespace and keeps exactly one hook", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.ok(
      ctx.calls.adds.every((entry) => entry.models.every((model) => !model.id.startsWith("auto/"))),
      "no auto/ model ids without 2+ accounts",
    )
    assert.ok(
      ctx.calls.adds.every((entry) => entry.info.id === "mistral-vibe"),
      "the single-account config registers only the one provider",
    )
    assert.equal(ctx.calls.hooks.length, 1, "only the single provider's sdk hook")
    assert.equal(ctx.calls.hooks[0].options.providerID, "mistral-vibe")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("REGRESSION: absent accounts register the ONE provider with ZERO models, and every registered id is namespace-prefixed", async () => {
  const saved = {
    type: "catalog",
    version: "t",
    source: "cache",
    models: [
      {
        id: "zai-glm-5-3-flash",
        name: "GLM Flash",
        context: 2000,
        output: 200,
        images: false,
        efforts: [],
        authenticated: true,
      },
      {
        id: "mistral-large-3",
        name: "Mistral Large 3",
        context: 1000,
        output: 100,
        images: true,
        efforts: [],
        authenticated: true,
      },
    ],
  }
  // ALL-NAMED: absent accounts resolve to ZERO accounts - the single provider
  // still registers (visible, with its commands) but serves no models until
  // an account is added. There is no default main account and no merge step.
  const bare = mockContext({ saved, connection: CONNECTION })
  const teardownBare = await plugin.setup(bare)
  try {
    const ids = [...new Set(bare.calls.adds.map((entry) => entry.info.id))]
    assert.deepEqual(ids, ["mistral-vibe"], "the one provider is registered even with zero accounts")
    assert.deepEqual(
      bare.calls.adds[0].models,
      [],
      "absent accounts means ZERO models - no default account is ever prepended",
    )
    assert.equal(bare.calls.hooks.length, 1, "the single sdk hook still installs")
    // With one named account, every registered model id is namespace-prefixed:
    // the account's slug namespace, no unprefixed id anywhere. There is no
    // accounts-shape whose registration leaks an unprefixed model id.
    const named = mockContext({
      saved,
      connection: CONNECTION,
      options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
    })
    const teardownNamed = await plugin.setup(named)
    try {
      const unprefixed = named.calls.adds[0].models.filter((model) => !model.id.includes("/"))
      assert.deepEqual(
        unprefixed,
        [],
        "every registered model id is <slug>/<model> - no unprefixed registration exists",
      )
      const namespaced = named.calls.adds[0].models.filter((model) => model.id.startsWith("mistral-vibe/"))
      assert.equal(namespaced.length, 2, "the account's models are registered under its slug namespace")
      assert.ok(
        named.calls.adds[0].models.every((model) => model.name.endsWith("(Mistral Vibe)")),
        "every model carries the (Account) label",
      )
      assert.equal(named.calls.hooks.length, 1, "one account still derives no auto route")
    } finally {
      await teardownNamed()
    }
  } finally {
    await teardownBare()
  }
})

test("the auto/ namespace serves each request through the budget-winning account's bridge environment", async () => {
  const saved = {
    type: "catalog",
    version: "3.1.3",
    source: "cache",
    models: [
      {
        id: "zai-glm-5-3-flash",
        name: "GLM Flash",
        context: 2000,
        output: 200,
        images: false,
        efforts: [],
        authenticated: true,
      },
    ],
  }
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
    saved,
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The setup-time budget fetch lands first; seed the ranking once it did.
    await poll(
      () => autoState("mistral-vibe-a").budget !== undefined && autoState("mistral-vibe-b").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    recordBudget("mistral-vibe-a", { remaining: 1 }, Date.now())
    recordBudget("mistral-vibe-b", { remaining: 999 }, Date.now())
    assert.equal(ctx.calls.hooks.length, 1, "the auto route rides the single provider hook")
    const { hook } = ctx.calls.hooks[0]
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    hook(event)
    assert.ok(event.sdk, "the hook must install an sdk")
    const model = event.sdk.languageModel("auto/zai-glm-5-3-flash")
    assert.equal(model.modelId, "zai-glm-5-3-flash", "the auto route hands VibeModel the RAW id")
    process.env.FAKE_BRIDGE_SCENARIO = "env-echo"
    const result = await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })
    const text = result.content.find((part) => part.type === "text")?.text
    assert.ok(
      text?.includes("file_keyring.b.json"),
      `the budget-winning account B must serve through its own bridge environment, got: ${text}`,
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("fetchBudgetViaBridge maps the budget event's identity and allowance into the plugin-local usage record verbatim", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "budget-identity"
  const { usageRecord, resetUsageStore } = await import("../src/usage.ts")
  resetUsageStore()
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () =>
        usageRecord("mistral-vibe-a")?.identity !== undefined && usageRecord("mistral-vibe-b")?.identity !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the identity-bearing budget fetch" },
    )
    const record = usageRecord("mistral-vibe-a")
    // The session's display identity rides into the plugin-local record
    // verbatim (email and name, nothing recomputed, nothing dropped).
    assert.deepEqual(record.identity, { email: "fixture@example.invalid", name: "Fixture Name" })
    // The allowance figure rides alongside: the aggregate percent's denominator.
    assert.equal(record.initialBudget, 10, "initial_budget maps into the record as the allowance figure")
    // The figures keep their own mapping discipline.
    assert.equal(record.percentRemaining, 57.5, "the percent is 100 minus the payload's usage_percentage")
    assert.equal(record.remaining, 5.75, "the remaining computation stays the top-level one")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a budget fetch answered without a budget event records the real cause", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "stream"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () =>
        autoState("mistral-vibe-a").budgetError !== undefined && autoState("mistral-vibe-b").budgetError !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the budget-less answer to be recorded" },
    )
    assert.match(autoState("mistral-vibe-a").budgetError.message, /no budget/)
    assert.ok(autoState("mistral-vibe-a").budgetFailures >= 1, "the failure count grows")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("fetchBudgetViaBridge maps the budget event's windows into the stored budget verbatim; the remaining computation and the 5-minute interval stay untouched", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "budget-windows"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () =>
        autoState("mistral-vibe-a").budget?.windows !== undefined &&
        autoState("mistral-vibe-b").budget?.windows !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the windows-bearing budget fetch" },
    )
    const budget = autoState("mistral-vibe-a").budget
    // The payload's windows array rides into the stored budget verbatim: names
    // and figures untouched, nothing dropped, nothing recomputed (the
    // findings' live month entry plus the assumed week sibling).
    assert.deepEqual(budget.windows, [
      {
        name: "month",
        counts_for: "customer",
        amount: 300.0,
        used: 43.9795371,
        usage_percentage: 14.6598457,
        included: true,
        resets_at: "2026-12-26T00:00:00Z",
      },
      {
        name: "week",
        counts_for: "customer",
        amount: 100.0,
        used: 61.2,
        usage_percentage: 61.2,
        included: true,
        resets_at: "2026-12-28T09:00:00Z",
      },
    ])
    assert.equal(
      budget.remaining,
      5.75,
      "the remaining computation stays the top-level one (initial_budget * (1 - usage_percentage / 100))",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
  // The 5-minute budget cadence interval keeps its timer semantics after the
  // always-on extraction and the publish wiring: the interval still registers
  // at BUDGET_TTL_MS over the refresh-then-publish path, no new timer
  // machinery.
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  assert.ok(
    source.includes("setInterval(() => void refreshAndPublish(), BUDGET_TTL_MS)"),
    "the budget cadence interval keeps registering at BUDGET_TTL_MS",
  )
})

test("fetchUsage carries a null window amount into the plugin-local usage record verbatim (the issue-47 payload: a numeric month beside a null week)", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "budget-window-null-amount"
  const { usageRecord, resetUsageStore } = await import("../src/usage.ts")
  resetUsageStore()
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () =>
        usageRecord("mistral-vibe-a")?.windows !== undefined && usageRecord("mistral-vibe-b")?.windows !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the null-amount windows-bearing budget fetch" },
    )
    const record = usageRecord("mistral-vibe-a")
    // The payload's windows ride into the plugin-local record verbatim: the
    // numeric monthly amount beside the null weekly amount, the null carried
    // explicitly - never invented into a numeric limit, never dropped (the
    // reporter's reduced issue-47 shape, synthetic figures only).
    assert.deepEqual(record.windows, [
      {
        name: "month",
        counts_for: "customer",
        amount: 300.0,
        used: 43.9795371,
        usage_percentage: 14.6598457,
        included: true,
        resets_at: "2026-12-26T00:00:00Z",
      },
      {
        name: "week",
        counts_for: "customer",
        amount: null,
        usage_percentage: 61.2,
        included: true,
        resets_at: "2026-12-28T09:00:00Z",
      },
    ])
    // The rest of the mapping discipline is untouched by the null window.
    assert.equal(record.percentRemaining, 57.5, "the percent is 100 minus the payload's usage_percentage")
    assert.equal(record.remaining, 5.75, "the remaining computation stays the top-level one")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a single-account config fetches a budget on the always-on cadence: the runtime store holds it and the plugin-local store holds the percent", async () => {
  const { usageRecord } = await import("../src/usage.ts")
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The always-on cadence's setup fetch: without the auto route this
    // round-trip never ran before the extraction.
    await poll(() => autoState("mistral-vibe").budget !== undefined, {
      timeoutMs: 20_000,
      intervalMs: 25,
      label: "the setup-time budget fetch",
    })
    // The runtime store holds the budget (the same store of truth the router
    // and the status surfaces read) ...
    assert.ok(autoState("mistral-vibe").budget, "the runtime store holds the account's budget")
    // ... AND the plugin-local store holds the percent - the one figure the
    // runtime store never keeps, captured at fetch time (the A2 gap closed).
    const record = usageRecord("mistral-vibe")
    assert.ok(record, "the plugin-local usage store holds the account's figures")
    assert.equal(record.percentRemaining, 57.5, "the percent is 100 minus the payload's 42.5, recorded at fetch time")
    assert.equal(
      record.remaining,
      autoState("mistral-vibe").budget.remaining,
      "the same remaining value the runtime store keeps",
    )
    assert.equal(record.currency, "USD", "the payload's currency rides into the plugin-local store")
    assert.ok(record.fetchedAt !== undefined, "the fetch time is recorded")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("under the auto route one refresh runs exactly one budget round-trip per account and the router's fetch rides the wrapper", async () => {
  const { BUDGET_TTL_MS } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  const { usageRecord, resetUsageStore } = await import("../src/usage.ts")
  const counterFile = join(tmpdir(), `vibe-budget-counter-${process.pid}.json`)
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The setup-time budget fetch must be complete before the counted refresh.
    await poll(
      () => autoState("mistral-vibe-a").budget !== undefined && autoState("mistral-vibe-b").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    // Age both budgets past the TTL so the counted refresh has work to do.
    const stale = Date.now() - BUDGET_TTL_MS - 60_000
    recordBudget("mistral-vibe-a", { remaining: 1 }, stale)
    recordBudget("mistral-vibe-b", { remaining: 2 }, stale)
    // Wipe the plugin-local figures: their reappearance below proves THIS
    // refresh's fetches went through the wrapper (the percent-recording seam).
    resetUsageStore()
    writeFileSync(counterFile, "0")
    process.env.FAKE_BRIDGE_BUDGET_COUNTER_FILE = counterFile
    try {
      await command(ctx, "opencode-mistral-vibe:refresh").execute({
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      })
      const roundTrips = Number.parseInt(readFileSync(counterFile, "utf8").trim() || "0", 10)
      assert.equal(
        roundTrips,
        2,
        "exactly one budget round-trip per account (the router owns the fetch; no plugin refresher runs alongside it)",
      )
      const a = usageRecord("mistral-vibe-a")
      assert.ok(a?.percentRemaining !== undefined, "the router's fetch rode the wrapper (the percent is recorded)")
      assert.equal(a.percentRemaining, 57.5)
    } finally {
      delete process.env.FAKE_BRIDGE_BUDGET_COUNTER_FILE
      rmSync(counterFile, { force: true })
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a three-account refresh runs each account's budget round-trip under its OWN credential store", async () => {
  const { BUDGET_TTL_MS } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  const keyringEchoFile = join(tmpdir(), `vibe-budget-keyring-${process.pid}.json`)
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }, { name: "C" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The setup-time budget fetch must be complete before the counted refresh.
    await poll(
      () =>
        autoState("mistral-vibe-a").budget !== undefined &&
        autoState("mistral-vibe-b").budget !== undefined &&
        autoState("mistral-vibe-c").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    // Age all three budgets past the TTL so the counted refresh has work to do.
    const stale = Date.now() - BUDGET_TTL_MS - 60_000
    recordBudget("mistral-vibe-a", { remaining: 1 }, stale)
    recordBudget("mistral-vibe-b", { remaining: 2 }, stale)
    recordBudget("mistral-vibe-c", { remaining: 3 }, stale)
    // The fake bridge echoes the VIBE_FILE_KEYRING_PATH it ran under for every
    // budget round-trip (the env-echo pattern), so this refresh's three
    // round-trips must each carry their account's OWN credential store - the
    // identical-figures question's credential pin: three distinct values
    // mapped to the right accounts, never one store shared across accounts.
    writeFileSync(keyringEchoFile, "")
    process.env.FAKE_BRIDGE_BUDGET_KEYRING_FILE = keyringEchoFile
    try {
      await command(ctx, "opencode-mistral-vibe:refresh").execute({
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      })
      const echoed = readFileSync(keyringEchoFile, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .sort()
      assert.equal(echoed.length, 3, "exactly three budget round-trips, one per account")
      const expected = resolveConfig(ctx.options)
        .accounts.map((account) => account.credentials)
        .sort()
      assert.deepEqual(
        echoed,
        expected,
        "each round-trip ran under its OWN account credential store (VIBE_FILE_KEYRING_PATH)",
      )
      assert.equal(new Set(echoed).size, 3, "three distinct stores: no account read another account's credentials")
    } finally {
      delete process.env.FAKE_BRIDGE_BUDGET_KEYRING_FILE
      rmSync(keyringEchoFile, { force: true })
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the reload path wipes the plugin-local usage store beside the auto state", async () => {
  const { recordUsage, usageRecord } = await import("../src/usage.ts")
  const first = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }] },
  })
  const teardownFirst = await plugin.setup(first)
  await teardownFirst()
  // Seed figures the way the fetch wrapper records them, as a previous plugin
  // instance would have left them behind.
  recordUsage({ id: "mistral-vibe-a" }, { percentRemaining: 50, remaining: 10, currency: "EUR" })
  assert.ok(usageRecord("mistral-vibe-a"), "the plugin-local store holds the seeded figures")
  const second = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }] },
  })
  const teardownSecond = await plugin.setup(second)
  try {
    assert.equal(
      usageRecord("mistral-vibe-a"),
      undefined,
      "a reload starts clean: the usage store is wiped beside the auto state",
    )
  } finally {
    await teardownSecond()
  }
})

test("setup registers exactly ONE usage RPC with the definition's id, snapshot method and updated event", async () => {
  const { USAGE_RPC } = await import("../src/usage.ts")
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(ctx.calls.rpcRegistrations.length, 1, "exactly one ctx.rpc.register call")
    const { definition, handlers } = ctx.calls.rpcRegistrations[0]
    assert.equal(definition, USAGE_RPC, "the registered definition is USAGE_RPC itself")
    assert.equal(USAGE_RPC.id, "opencode.mistral-vibe.usage")
    assert.deepEqual(Object.keys(definition.methods), ["snapshot"], "the single snapshot method")
    assert.deepEqual(Object.keys(definition.events), ["updated"], "the single updated event")
    assert.equal(typeof handlers.snapshot, "function", "the snapshot handler is registered")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the setup fetch publishes: the updated event fires with the configured accounts", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () =>
        ctx.calls.rpcEmits.some(
          (emit) =>
            emit.name === "updated" &&
            emit.data?.accounts?.length === 1 &&
            emit.data.accounts[0]?.id === "mistral-vibe" &&
            emit.data.accounts[0]?.percentRemaining !== undefined,
        ),
      { timeoutMs: 20_000, intervalMs: 25, label: "the updated event after the setup fetch" },
    )
    const emit = ctx.calls.rpcEmits.find((entry) => entry.name === "updated")
    assert.ok(emit, "an updated event was emitted after the setup fetch")
    assert.deepEqual(
      emit.data.accounts.map((account) => account.id),
      ["mistral-vibe"],
      "the payload's accounts match the configured accounts",
    )
    assert.equal(emit.data.auto, false)
    assert.ok(emit.data.generatedAt > 0, "the payload carries its generation time")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the publish writes the durable usage-snapshot copy and the method serves it at cold start, the fresh build after a fetch", async () => {
  const { resetUsageStore } = await import("../src/usage.ts")
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // After the setup fetch's publish, the durable copy exists.
    await poll(() => ctx.calls.storageSet.some((entry) => entry.key === "usage-snapshot"), {
      timeoutMs: 20_000,
      intervalMs: 25,
      label: "the durable usage-snapshot write",
    })
    assert.equal(ctx.calls.rpcRegistrations.length, 1)
    const { handlers } = ctx.calls.rpcRegistrations[0]
    // Cold start: no fetch completed for THIS instance (the in-memory store
    // wiped, every account pending) - the handler serves the durable copy
    // written by the last publish, with the figures that copy carries.
    resetUsageStore()
    const served = await handlers.snapshot({})
    assert.equal(served.accounts.length, 1)
    assert.equal(served.accounts[0].id, "mistral-vibe")
    assert.equal(served.accounts[0].percentRemaining, 57.5, "the cold-start fallback serves the durable copy's figures")
    assert.ok(served.generatedAt > 0, "the durable copy carries its own generation time (its age renders honestly)")
    // After one fetch the method serves the fresh store-built snapshot.
    await command(ctx, "opencode-mistral-vibe:refresh").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    const fresh = await handlers.snapshot({})
    assert.equal(fresh.accounts[0].percentRemaining, 57.5, "the fresh build serves the live store's figures")
    assert.notEqual(fresh.generatedAt, served.generatedAt, "the fresh build carries its own generation time")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the refresh command runs the budget refresh for a single-account config too, then publishes", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // Let the setup fetch land so the command's own refresh is provable.
    await poll(() => autoState("mistral-vibe").budget !== undefined, {
      timeoutMs: 20_000,
      intervalMs: 25,
      label: "the setup-time budget fetch",
    })
    const fetchedAtBefore = autoState("mistral-vibe").budget.fetchedAt
    const emitsBefore = ctx.calls.rpcEmits.filter((emit) => emit.name === "updated").length
    const writesBefore = ctx.calls.storageSet.filter((entry) => entry.key === "usage-snapshot").length
    await command(ctx, "opencode-mistral-vibe:refresh").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.ok(
      autoState("mistral-vibe").budget.fetchedAt > fetchedAtBefore,
      "the command's budget refresh ran for the single-account config",
    )
    assert.ok(
      ctx.calls.rpcEmits.filter((emit) => emit.name === "updated").length > emitsBefore,
      "the emit follows the refresh (publishSnapshot ran)",
    )
    assert.ok(
      ctx.calls.storageSet.filter((entry) => entry.key === "usage-snapshot").length > writesBefore,
      "the durable copy was written again",
    )
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the status command refreshes the budgets and publishes the snapshot before rendering (the sidebar stays current)", async () => {
  const { _setStatusDeps } = await import("../src/status.ts")
  // The five zero-spend probes stay seamed (offline, no spawns); the auto-state
  // and clock reads stay on their PRODUCTION defaults so the refreshed budget
  // is observable in the real runtime store.
  _setStatusDeps({
    probeVersion: async () => PIN,
    store: async () => ({ state: "exists-readable" }),
    backend: async () => ({ ok: true }),
    bridge: async () => ({
      catalog: {
        type: "catalog",
        version: "3.1.3",
        source: "remote",
        models: [
          { id: "model-a", name: "A", context: 5, output: 5, images: false, efforts: [], authenticated: true },
          { id: "model-b", name: "B", context: 5, output: 5, images: false, efforts: [], authenticated: false },
        ],
      },
    }),
    log: async () => ({ exists: true, size: 1234 }),
  })
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // Let the setup fetch land so the command's own refresh is provable.
    await poll(() => autoState("mistral-vibe").budget !== undefined, {
      timeoutMs: 20_000,
      intervalMs: 25,
      label: "the setup-time budget fetch",
    })
    const fetchedAtBefore = autoState("mistral-vibe").budget.fetchedAt
    const emitsBefore = ctx.calls.rpcEmits.filter((emit) => emit.name === "updated").length
    const writesBefore = ctx.calls.storageSet.filter((entry) => entry.key === "usage-snapshot").length
    await command(ctx, "opencode-mistral-vibe:status").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.ok(
      autoState("mistral-vibe").budget.fetchedAt > fetchedAtBefore,
      "the command's budget refresh ran before the snapshot was rendered",
    )
    assert.ok(
      ctx.calls.rpcEmits.filter((emit) => emit.name === "updated").length > emitsBefore,
      "the usage-snapshot publish emitted the updated event (the sidebar push)",
    )
    assert.ok(
      ctx.calls.storageSet.filter((entry) => entry.key === "usage-snapshot").length > writesBefore,
      "the durable usage-snapshot copy was written again",
    )
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
  } finally {
    await teardown()
    _setStatusDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the 30-minute catalog tick refreshes every account's catalog and teardown clears it", async () => {
  const { _setCatalogTick, CATALOG_REFRESH_MS } = await import("../src/index.ts")
  let trigger
  let registeredMs = 0
  let cleared = false
  _setCatalogTick((callback, ms) => {
    registeredMs = ms
    trigger = callback
    return { unref() {}, clear: () => (cleared = true) }
  })
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(registeredMs, 30 * 60 * 1000, "the tick is registered at the 30-minute cadence")
    assert.equal(registeredMs, CATALOG_REFRESH_MS)
    const reloadsBefore = ctx.calls.reloads
    const storedBefore = ctx.calls.storageSet.length
    trigger()
    await poll(() => ctx.calls.reloads >= reloadsBefore + 2, {
      timeoutMs: 20_000,
      intervalMs: 25,
      label: "the tick's refresh of both accounts",
    })
    const stored = ctx.calls.storageSet.slice(storedBefore).map((entry) => entry.key)
    assert.ok(
      stored.includes("catalog:mistral-vibe-a") && stored.includes("catalog:mistral-vibe-b"),
      "the tick must refresh every configured account's catalog",
    )
  } finally {
    await teardown()
    _setCatalogTick(undefined)
  }
  assert.equal(cleared, true, "teardown must clear the catalog tick")
})

test("the auto provider refreshes the catalogs and retries a model that appears only after the refresh", async () => {
  // The missing-refresh clamp is module state shared by every router in this
  // process (the T2 flake: a clamp set by any earlier auto request survives
  // into this test and silently skips the refresh). Start clean.
  resetAutoState()
  const counterFile = join(tmpdir(), `vibe-catalog-counter-${process.pid}.json`)
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () => autoState("mistral-vibe-a").budget !== undefined && autoState("mistral-vibe-b").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    recordBudget("mistral-vibe-a", { remaining: 1 }, Date.now())
    recordBudget("mistral-vibe-b", { remaining: 999 }, Date.now())
    const { hook } = ctx.calls.hooks[0]
    assert.equal(ctx.calls.hooks.length, 1, "the auto route rides the single provider hook")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    hook(event)
    const model = event.sdk.languageModel("auto/mistral-large-3")
    assert.equal(model.modelId, "mistral-large-3", "the auto route hands VibeModel the RAW id")
    // The model is in neither account's catalog yet; catalog-appears serves it
    // from the second catalog-appears request on (the counter file makes the
    // count deterministic across the pool's cold spawns).
    writeFileSync(counterFile, "0")
    process.env.FAKE_BRIDGE_SCENARIO = "catalog-appears"
    process.env.FAKE_BRIDGE_CATALOG_COUNTER_FILE = counterFile
    const storedBefore = ctx.calls.storageSet.length
    const events = []
    await model.execute({ type: "probe" }, (emitted) => events.push(emitted), AbortSignal.timeout(30_000))
    const served = events.find((emitted) => emitted.type === "catalog")
    assert.ok(served, "the retried request must be served after the refresh")
    assert.ok(
      served.models.some((entry) => entry.id === "mistral-large-3"),
      "the serving catalog must be the refreshed one that now offers the model",
    )
    const stored = ctx.calls.storageSet.slice(storedBefore).map((entry) => entry.key)
    assert.ok(
      stored.includes("catalog:mistral-vibe-a") && stored.includes("catalog:mistral-vibe-b"),
      "the refresh-on-missing-model must have refreshed both accounts' catalogs",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
    delete process.env.FAKE_BRIDGE_CATALOG_COUNTER_FILE
    rmSync(counterFile, { force: true })
  }
})

test("a model no account offers surfaces the original never-masked error", async () => {
  // Same clamp hygiene: this test needs the refresh-on-missing-model to RUN.
  resetAutoState()
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const { hook } = ctx.calls.hooks[0]
    assert.equal(ctx.calls.hooks.length, 1, "the auto route rides the single provider hook")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    hook(event)
    const model = event.sdk.languageModel("auto/kimi-k2")
    const reloadsBefore = ctx.calls.reloads
    await assert.rejects(
      model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      (error) =>
        error.message ===
        'No configured Mistral Vibe account offers model "kimi-k2" for the auto route (mistral-vibe/auto/kimi-k2). ' +
          "Configured accounts: mistral-vibe-a, mistral-vibe-b.",
    )
    assert.ok(
      ctx.calls.reloads >= reloadsBefore + 2,
      "the refresh-on-missing-model ran before the original error surfaced",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a model offered but unauthenticated everywhere counts as absent for the auto provider", async () => {
  // Same clamp hygiene as the other auto-selection tests.
  resetAutoState()
  process.env.FAKE_BRIDGE_SCENARIO = "unauthenticated-catalog"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const { hook } = ctx.calls.hooks[0]
    assert.equal(ctx.calls.hooks.length, 1, "the auto route rides the single provider hook")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    hook(event)
    const model = event.sdk.languageModel("auto/fake-model")
    await assert.rejects(
      model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      (error) =>
        error.message ===
        'No configured Mistral Vibe account offers model "fake-model" for the auto route (mistral-vibe/auto/fake-model). ' +
          "Configured accounts: mistral-vibe-a, mistral-vibe-b.",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the tick's refresh failures log the real cause and never break the tick", async () => {
  const { _setCatalogTick } = await import("../src/index.ts")
  let trigger
  _setCatalogTick((callback) => {
    trigger = callback
    return { unref() {}, clear() {} }
  })
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  ctx.storage.set = async () => {
    throw new Error("storage exploded")
  }
  const logged = []
  const originalError = console.error
  console.error = (...args) => logged.push(args.map((value) => String(value)).join(" "))
  try {
    trigger()
    const deadline = Date.now() + 20_000
    while (!logged.some((line) => line.includes("storage exploded")) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.ok(
      logged.some((line) => line.includes("storage exploded")),
      `the real cause must be logged, got: ${JSON.stringify(logged)}`,
    )
  } finally {
    console.error = originalError
    await teardown()
    _setCatalogTick(undefined)
  }
})

// --- the /opencode-mistral-vibe:report command (plan-report-issue-execution.md T2) ---

const REPORT_DESCRIPTION =
  "Collect plugin diagnostics (version, platform, account statuses, log pointers) and steer the agent to draft a GitHub bug report for your approval."

test("the report command registers beside version with the D1 name and description", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const names = ctx.calls.commands.map((definition) => definition.name)
    assert.deepEqual(names, [
      "opencode-mistral-vibe:version",
      "opencode-mistral-vibe:report",
      "opencode-mistral-vibe:help",
      "opencode-mistral-vibe:status",
      "opencode-mistral-vibe:models",
      "opencode-mistral-vibe:refresh",
      "opencode-mistral-vibe:sidebar-usage",
      "opencode-mistral-vibe:statusbar-usage",
      "opencode-mistral-vibe:accounts",
    ])
    const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:report")
    assert.equal(command.description, REPORT_DESCRIPTION)
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the report command executes and steers exactly ONE message with the collected draft", async () => {
  const { REPORT_INSTRUCTIONS } = await import("../src/report.ts")
  const saved = {
    type: "catalog",
    version: "3.1.3",
    source: "cache",
    models: [
      { id: "fake-model", name: "Fake", context: 5, output: 5, images: false, efforts: [], authenticated: true },
    ],
  }
  const ctx = mockContext({
    saved,
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:report")
    assert.ok(command, "the report command must be registered")
    await command.execute({ sessionID: "ses_test", prompt: { text: "  A rough title  " }, delivery: "steer" })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(steered.text.includes("opencode-mistral-vibe report:"))
    assert.ok(steered.text.includes('Suggested issue title: "A rough title"'), "the trimmed prompt seeds the title")
    assert.ok(
      steered.text.includes('Account "Mistral Vibe": connected, authenticated'),
      "the account reader reads connection state and the stored catalog",
    )
    assert.ok(steered.text.includes("opencode-version:"))
    assert.ok(steered.text.endsWith(REPORT_INSTRUCTIONS), "the instruction block is steered as the tail")
    // A second invocation steers exactly one more message, in the bare-run shape.
    ctx.calls.prompts.length = 0
    ctx.integration.connection.active = async () => undefined
    ctx.storage.get = async (key) => (key === "update" ? { lastCheck: Date.now() } : undefined)
    await command.execute({ sessionID: "ses_test2", prompt: { text: "   " }, delivery: "steer" })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer per invocation")
    assert.ok(!ctx.calls.prompts[0].text.includes("Suggested issue title:"), "whitespace-only is a bare run")
    assert.ok(ctx.calls.prompts[0].text.includes('Account "Mistral Vibe": not connected'))
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("an assembly failure steers exactly ONE message carrying the real error", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:report")
    await command.execute({ sessionID: "ses_test", prompt: undefined, delivery: "steer" })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer even when the assembly fails")
    assert.ok(
      ctx.calls.prompts[0].text.startsWith("The report could not be assembled: "),
      "the assembly failure names itself",
    )
    assert.ok(ctx.calls.prompts[0].text.includes("reading 'text'"), "the steered failure carries the real cause")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the /opencode-mistral-vibe:help command (plan-help-command.md T2) ---

const HELP_DESCRIPTION = "Show the plugin's commands, options summary and documentation links"

test("the help command registers beside version/report with the plan name and description", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:help")
    assert.ok(command, "the help command must be registered under its full plugin-prefixed name")
    assert.equal(command.description, HELP_DESCRIPTION)
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the help command executes and steers exactly ONE machine-friendly message", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:help")
    await command.execute({ sessionID: "ses_test", prompt: { text: "ignored args" }, delivery: "steer" })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.match(
      steered.text.split("\n")[0],
      /^opencode-mistral-vibe help - installed version \d+\.\d+\.\d+$/,
      "the steered message opens with the help header and the real installed version",
    )
    assert.ok(steered.text.includes("Commands:"), "the Commands section is in the steered message")
    assert.ok(steered.text.includes("Options:"), "the Options section is in the steered message")
    assert.ok(steered.text.includes("Links:"), "the Links section is in the steered message")
    assert.ok(steered.text.includes("/opencode-mistral-vibe:help - this command"))
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the registered commands and the help content stay in sync (both directions)", async () => {
  const { COMMAND_SUMMARY } = await import("../src/help.ts")
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:help")
    await command.execute({ sessionID: "ses_test", prompt: { text: "" }, delivery: "steer" })
    const helpText = ctx.calls.prompts[0].text
    const listed = [...helpText.matchAll(/^\/opencode-mistral-vibe:(\S+)/gm)].map((match) => match[1])
    const registered = ctx.calls.commands.map((definition) => definition.name.replace("opencode-mistral-vibe:", ""))
    assert.equal(registered.length, 9, "nine commands are registered")
    assert.equal(COMMAND_SUMMARY.length, 9, "COMMAND_SUMMARY lists exactly nine entries")
    assert.deepEqual(
      [...listed].sort(),
      [...registered].sort(),
      "every registered command is listed in the help and every listed command is registered",
    )
    for (const entry of COMMAND_SUMMARY) {
      assert.ok(registered.includes(entry.name), `COMMAND_SUMMARY entry "${entry.name}" must be a registered command`)
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the visibility commands (plan-visibility-commands.md T3) ---

const STATUS_DESCRIPTION =
  "Show per-account connection, budget, usage limits, cooldowns, catalog sources, the runtime line and the zero-spend health probes"
const MODELS_DESCRIPTION = "List each account's models with costs and authenticated state"
const REFRESH_DESCRIPTION = "Refresh every account's catalog and budget now, then summarize"
const STATUS_FOOTER_REMOVED =
  "The auto route (the auto/ model namespace inside the single mistral-vibe provider, present with 2+ accounts)"
const STATUS_LOG_TAIL = "present, 1234 bytes (cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)"
const MODELS_FOOTER =
  "/opencode-mistral-vibe:refresh fetches fresh catalogs; the auto route's union (the auto/ model namespace, present with 2+ accounts) spans exactly these per-account lists, authenticated entries only."
const EVERY_ACCOUNT_LINE = "Budget refresh: ran (the same fetch the 5-minute cadence uses for every account)."
const RAN_LINE = "Budget refresh: ran (the same fetch the 5-minute auto cadence uses)."
const SIDEBAR_USAGE_DESCRIPTION = "Toggle the TUI sidebar's Mistral Vibe usage block between shown and hidden"
const STATUSBAR_USAGE_DESCRIPTION = "Toggle the TUI status bar's Mistral Vibe usage data between shown and hidden"

const command = (ctx, name) => {
  const definition = ctx.calls.commands.find((entry) => entry.name === name)
  assert.ok(definition, `the ${name} command must be registered under its full plugin-prefixed name`)
  return definition
}

test("the three visibility commands register beside the existing suite, bare-args in COMMAND_SUMMARY", async () => {
  const { COMMAND_SUMMARY } = await import("../src/help.ts")
  const ctx = mockContext({})
  const teardown = await plugin.setup(ctx)
  try {
    const descriptions = new Map(ctx.calls.commands.map((definition) => [definition.name, definition.description]))
    for (const [name, description] of [
      ["opencode-mistral-vibe:status", STATUS_DESCRIPTION],
      ["opencode-mistral-vibe:models", MODELS_DESCRIPTION],
      ["opencode-mistral-vibe:refresh", REFRESH_DESCRIPTION],
    ]) {
      assert.equal(descriptions.get(name), description, `the ${name} command registers with its plan description`)
      const short = name.replace("opencode-mistral-vibe:", "")
      const entry = COMMAND_SUMMARY.find((candidate) => candidate.name === short)
      assert.ok(entry, `COMMAND_SUMMARY gains the ${short} entry`)
      assert.equal(entry.args, "", "the visibility commands are bare runs (no args)")
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the usage-visibility toggle commands (the collapse initiative's commands
// slice): two persisted settings the commands flip server-side through the
// SAME durable storage surface the TUI reads (the credential-death precedent
// - the server writes the key, the TUI store reads it), steering exactly ONE
// confirmation stating the new state.

test("the two usage-visibility toggle commands register beside the suite, bare-args in COMMAND_SUMMARY", async () => {
  const { COMMAND_SUMMARY } = await import("../src/help.ts")
  const ctx = mockContext({})
  const teardown = await plugin.setup(ctx)
  try {
    const descriptions = new Map(ctx.calls.commands.map((definition) => [definition.name, definition.description]))
    for (const [name, description] of [
      ["opencode-mistral-vibe:sidebar-usage", SIDEBAR_USAGE_DESCRIPTION],
      ["opencode-mistral-vibe:statusbar-usage", STATUSBAR_USAGE_DESCRIPTION],
    ]) {
      assert.equal(descriptions.get(name), description, `the ${name} command registers with its pinned description`)
      const short = name.replace("opencode-mistral-vibe:", "")
      const entry = COMMAND_SUMMARY.find((candidate) => candidate.name === short)
      assert.ok(entry, `COMMAND_SUMMARY gains the ${short} entry`)
      assert.equal(entry.args, "", "the toggle commands are bare runs (no args)")
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the sidebar-usage command toggles the durable setting and steers the new state once per invocation", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const run = async () =>
      await command(ctx, "opencode-mistral-vibe:sidebar-usage").execute({
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      })
    await run()
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    assert.equal(ctx.calls.prompts[0].text, "Sidebar usage data: hidden", "the visible default flips to hidden first")
    assert.deepEqual(
      ctx.calls.storageSet.filter((entry) => entry.key === "sidebar-usage-visible"),
      [{ key: "sidebar-usage-visible", value: { visible: false } }],
      "the toggle writes the durable store under the documented key",
    )
    await run()
    assert.equal(ctx.calls.prompts.length, 2, "the second invocation steers its own one message")
    assert.equal(
      ctx.calls.prompts[1].text,
      "Sidebar usage data: shown",
      "the second toggle reads its own previous write back and flips to shown",
    )
    assert.deepEqual(
      ctx.calls.storageSet.filter((entry) => entry.key === "sidebar-usage-visible").at(-1),
      { key: "sidebar-usage-visible", value: { visible: true } },
      "the shown state lands in the durable store",
    )
    assert.equal(
      ctx.calls.storageSet.some((entry) => entry.key === "statusbar-usage-visible"),
      false,
      "the sidebar toggle never touches the status bar's own setting",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the statusbar-usage command toggles the durable setting and steers the new state once per invocation", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const run = async () =>
      await command(ctx, "opencode-mistral-vibe:statusbar-usage").execute({
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      })
    await run()
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    assert.equal(
      ctx.calls.prompts[0].text,
      "Status bar usage data: hidden",
      "the visible default flips to hidden first",
    )
    assert.deepEqual(
      ctx.calls.storageSet.filter((entry) => entry.key === "statusbar-usage-visible"),
      [{ key: "statusbar-usage-visible", value: { visible: false } }],
      "the toggle writes the durable store under the documented key",
    )
    await run()
    assert.equal(ctx.calls.prompts[1].text, "Status bar usage data: shown", "the second toggle flips back to shown")
    assert.deepEqual(
      ctx.calls.storageSet.filter((entry) => entry.key === "statusbar-usage-visible").at(-1),
      { key: "statusbar-usage-visible", value: { visible: true } },
      "the shown state lands in the durable store",
    )
    assert.equal(
      ctx.calls.storageSet.some((entry) => entry.key === "sidebar-usage-visible"),
      false,
      "the status bar toggle never touches the sidebar's own setting",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a failing storage write steers the toggle's real cause inline, never masked and never thrown past the command", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    ctx.storage.set = async (key) => {
      if (key === "sidebar-usage-visible" || key === "statusbar-usage-visible") throw new Error("disk quota exceeded")
      throw new Error("unexpected key")
    }
    await command(ctx, "opencode-mistral-vibe:sidebar-usage").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "the failed toggle still steers exactly ONE message")
    assert.equal(
      ctx.calls.prompts[0].text,
      "The sidebar usage setting could not be toggled: disk quota exceeded",
      "the real cause rides inline (never a mask, never a throw past the command)",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the status command steers exactly ONE message from the seeded in-memory state", async () => {
  const { _setStatusDeps } = await import("../src/status.ts")
  const { LOG_POINTERS } = await import("../src/report.ts")
  const NOW = Date.parse("2026-12-03T15:00:00.000Z")
  const saved = {
    type: "catalog",
    version: "3.1.3",
    source: "cache",
    models: [
      { id: "fake-model", name: "Fake", context: 5, output: 5, images: false, efforts: [], authenticated: true },
      { id: "locked-model", name: "Locked", context: 5, output: 5, images: false, efforts: [], authenticated: false },
    ],
  }
  // The wiring owns accounts/catalog/connection/auto/python/managed (explicit
  // deps win over the seam); the seam drives the auto-state and clock reads
  // the wiring leaves on their production defaults, plus the health probes
  // (all five, so the merged status command stays fully offline).
  _setStatusDeps({
    autoState: () => ({
      budget: { remaining: 12.5, fetchedAt: NOW - 60_000, resetAt: NOW + 3_900_000, currency: "EUR" },
      budgetError: undefined,
      budgetFailures: 0,
      cooldownUntil: NOW + 150_000,
      rateLimitCount: 3,
      rateLimitWindowStart: NOW - 60_000,
    }),
    now: () => NOW,
    probeVersion: async () => PIN,
    store: async () => ({ state: "exists-readable" }),
    backend: async () => ({ ok: true }),
    bridge: async () => ({
      catalog: {
        type: "catalog",
        version: "3.1.3",
        source: "remote",
        models: [
          { id: "model-a", name: "A", context: 5, output: 5, images: false, efforts: [], authenticated: true },
          { id: "model-b", name: "B", context: 5, output: 5, images: false, efforts: [], authenticated: false },
        ],
      },
    }),
    log: async () => ({ exists: true, size: 1234 }),
  })
  const ctx = mockContext({
    saved,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    ctx.integration.connection.active = async () => CONNECTION
    await command(ctx, "opencode-mistral-vibe:status").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(
      steered.text.startsWith(
        "opencode-mistral-vibe status: the command first runs the same budget refresh and usage-snapshot publish the refresh command runs (a zero-completion plan read, never a completion), then renders the snapshot sections from the plugin's in-memory state; the health sections run the zero-spend probes.",
      ),
    )
    assert.ok(
      steered.text.includes('Account "Mistral Vibe" (mistral-vibe): connected'),
      "the wiring's connection reader feeds the account line",
    )
    assert.ok(steered.text.includes("  Models: 1/2 authenticated"), "the stored catalog feeds the model counts")
    assert.ok(
      steered.text.includes("  Budget: 12.5 EUR remaining, resets in 1h 5m"),
      "the seamed auto state feeds the budget line",
    )
    assert.ok(
      steered.text.includes(
        "  429 cooldown: cooling until 2026-12-03T15:02:30.000Z (in 2m 30s), 3 429s in the rolling 10-minute window",
      ),
      "the seamed auto state feeds the cooldown line",
    )
    assert.ok(
      steered.text.includes("Catalog sources:\nMistral Vibe (mistral-vibe): cache"),
      "the stored catalog feeds the catalog source",
    )
    assert.ok(
      steered.text.includes(`, pinned mistral-vibe ${PIN}, managed runtime: `),
      "the runtime line renders the pinned version",
    )
    assert.ok(
      steered.text.includes(`Version gate:\nmistral-vibe version: ${PIN} (compatible with the pinned ${GATE} gate)`),
      "the version-vs-pin health verdict renders under the runtime line",
    )
    assert.ok(
      steered.text.includes(
        `Mistral Vibe (mistral-vibe): store ${join(homedir(), ".vibe", "file_keyring.mistral-vibe.json")} exists-readable`,
      ),
      "the credential store's existence and parseability render (never the content)",
    )
    assert.ok(
      steered.text.includes(`vibe_file_keyring under ${vibePython()}: loadable`),
      "the keyring-backend import probe renders",
    )
    assert.ok(
      steered.text.includes("Mistral Vibe (mistral-vibe): probe ok: catalog remote, 1/2 models authenticated"),
      "the zero-spend bridge probe renders with the seamed catalog",
    )
    assert.ok(
      steered.text.includes(
        "Diagnostics log (stat only - the content is never read):\n" +
          `${LOG_POINTERS.path}: present, 1234 bytes (cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)`,
      ),
      "the diagnostics log's stat renders with the cap note",
    )
    assert.ok(
      !steered.text.includes(STATUS_FOOTER_REMOVED),
      "no static auto-route paragraph rides the status message (removed as documentation, not status data)",
    )
    assert.ok(
      steered.text.endsWith(STATUS_LOG_TAIL),
      "the diagnostics log's stat line closes the message (the failure never truncates it)",
    )
  } finally {
    await teardown()
    _setStatusDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a status assembly failure steers exactly ONE message carrying the real error", async () => {
  const { _setStatusDeps } = await import("../src/status.ts")
  _setStatusDeps({
    now: () => {
      throw new Error("clock exploded")
    },
  })
  const ctx = mockContext({})
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:status").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer even when the assembly fails")
    assert.ok(
      ctx.calls.prompts[0].text.startsWith("The status could not be assembled: "),
      "the assembly failure names itself",
    )
    assert.ok(ctx.calls.prompts[0].text.includes("clock exploded"), "the steered failure carries the real cause")
  } finally {
    await teardown()
    _setStatusDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the models command steers exactly ONE message with the cost lines and the honesty line", async () => {
  const { _setStatusDeps } = await import("../src/status.ts")
  const saved = {
    type: "catalog",
    version: "3.1.3",
    source: "remote",
    models: [
      {
        id: "zai-glm-5-3-flash",
        name: "GLM Flash",
        context: 5,
        output: 5,
        images: false,
        efforts: [],
        authenticated: true,
      },
      {
        id: "mystery-model",
        name: "Mystery",
        context: 5,
        output: 5,
        images: false,
        efforts: [],
        authenticated: false,
      },
    ],
  }
  _setStatusDeps({
    prices: () => ({ "zai-glm-5-3-flash": { input: 3, output: 4, cache: { read: 0.2, write: 0.1 } } }),
  })
  const ctx = mockContext({
    saved,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:models").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(
      steered.text.startsWith(
        "opencode-mistral-vibe models: the per-account lists below come from the plugin's in-memory catalogs.",
      ),
    )
    assert.ok(steered.text.includes('Account "Mistral Vibe" (mistral-vibe):'))
    assert.ok(
      steered.text.includes(
        "zai-glm-5-3-flash: authenticated, input 3 / output 4 / cache read 0.2 / cache write 0.1 USD per 1M tokens",
      ),
      "the seamed price table drives the cost line",
    )
    assert.ok(
      steered.text.includes(
        "mystery-model: not authenticated, no price entry yet (a blank cost in OpenCode means the same - never free usage)",
      ),
      "an unpriced model renders the honesty line with its authenticated state",
    )
    assert.ok(steered.text.endsWith(MODELS_FOOTER), "the refresh-and-union footer closes the message")
  } finally {
    await teardown()
    _setStatusDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the refresh command without an auto provider steers the every-account refresh summary once", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const reloadsBefore = ctx.calls.reloads
    await command(ctx, "opencode-mistral-vibe:refresh").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(
      steered.text.startsWith(
        "opencode-mistral-vibe refresh: the refresh ran on demand; the summary below is the state after it.",
      ),
    )
    assert.ok(steered.text.includes(EVERY_ACCOUNT_LINE), "the no-auto line states the always-on fetch")
    assert.ok(ctx.calls.reloads > reloadsBefore, "the catalog refresh ran (refreshAllCatalogs was invoked)")
    assert.ok(
      steered.text.includes('Account "Mistral Vibe" (mistral-vibe): catalog remote, 5/5 models authenticated'),
      "the post-refresh per-account line renders",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the refresh command with an auto provider invokes both refresh functions and steers the ran-summary once", async () => {
  const { _setBudgetFetcher, BUDGET_TTL_MS } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // The setup-time budget fetch must be complete (its inflight entries
    // cleared) before the command runs, so the counting fetcher below sees
    // only the command's own budget refresh.
    await poll(
      () => autoState("mistral-vibe-a").budget !== undefined && autoState("mistral-vibe-b").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    // Age both budgets past the TTL so the command's own budget refresh has
    // work to do, and count its fetches through the budget-fetcher seam.
    const stale = Date.now() - BUDGET_TTL_MS - 60_000
    recordBudget("mistral-vibe-a", { remaining: 1 }, stale)
    recordBudget("mistral-vibe-b", { remaining: 2 }, stale)
    let fetched = 0
    _setBudgetFetcher(async () => {
      fetched++
      return { remaining: 42, currency: "EUR" }
    })
    const reloadsBefore = ctx.calls.reloads
    try {
      await command(ctx, "opencode-mistral-vibe:refresh").execute({
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      })
      assert.equal(fetched, 2, "the command's budget refresh fetched both accounts (refreshBudgets invoked)")
      assert.ok(
        ctx.calls.reloads >= reloadsBefore + 2,
        "the command's catalog refresh ran for both accounts (refreshAllCatalogs invoked)",
      )
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
      const steered = ctx.calls.prompts[0]
      assert.equal(steered.sessionID, "ses_test")
      assert.equal(steered.delivery, "steer")
      assert.ok(steered.text.startsWith("opencode-mistral-vibe refresh: "))
      assert.ok(steered.text.includes(RAN_LINE), "the ran line names the auto cadence")
      assert.ok(steered.text.includes("budget: 42 EUR remaining"), "the refreshed budgets render")
    } finally {
      _setBudgetFetcher(undefined)
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a failed budget refresh surfaces its real cause in the summary and the command still steers once", async () => {
  const { _setBudgetFetcher, BUDGET_TTL_MS } = await import("@aiprimitivesstudio/mistral-vibe-runtime/auto")
  const ctx = mockContext({
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () => autoState("mistral-vibe-a").budget !== undefined && autoState("mistral-vibe-b").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    const stale = Date.now() - BUDGET_TTL_MS - 60_000
    recordBudget("mistral-vibe-a", { remaining: 1 }, stale)
    recordBudget("mistral-vibe-b", { remaining: 2 }, stale)
    _setBudgetFetcher(async () => {
      throw new Error("quota exceeded")
    })
    try {
      await command(ctx, "opencode-mistral-vibe:refresh").execute({
        sessionID: "ses_test",
        prompt: { text: "" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer - a refresh failure never breaks the command")
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes(RAN_LINE))
      assert.ok(
        steered.text.includes("budget: fetch failed (real cause: quota exceeded)"),
        "the refresh failure's real cause renders in the summary",
      )
    } finally {
      _setBudgetFetcher(undefined)
    }
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the config-ux command (plan-config-ux-02-execution.md T2, citing D1/D3) ---
// It steers exactly ONE instruction message and is STEER-ONLY - the plugin
// never writes a config file and never deletes a credential store; the login
// verb and the add verb's launch run the guided sign-in (the plugin's ONE
// action) through the _setLoginDeps seam - every case below runs fully
// offline through the mockContext seam.

const ACCOUNTS_DESCRIPTION =
  "Add, remove or rename a Vibe account, or run its guided login (the command edits the config itself; the agent steer is the fallback)"

// The pinned D3 reload/restart wording (byte-exact, never rewrapped).
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

const STORE_ALPHA = join(homedir(), ".vibe", "file_keyring.alpha.json")
const STORE_STUDIO = join(homedir(), ".vibe", "file_keyring.studio.json")

const accountsContext = () =>
  mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }, { name: "Alpha" }] },
  })

// The programmatic config edit isolation: the command edits the config file
// itself, so every test that reaches an edit MUST run it against a TEMP home
// and config - never this machine's real ~/.config/opencode/opencode.json.
// The credential-store paths in the runtime config derive from the REAL
// home; the mapped fs seams redirect them into the temp home, so the rename
// verb's store move never touches a real store file either.
const { _setAccountsEditDeps } = await import("../src/accountsedit.ts")
const isolateAccountsEdit = (accounts) => {
  const home = mkdtempSync(join(tmpdir(), "accedit-home-"))
  const cwd = mkdtempSync(join(tmpdir(), "accedit-cwd-"))
  const configDir = join(home, ".config", "opencode")
  mkdirSync(configDir, { recursive: true })
  const configPath = join(configDir, "opencode.json")
  const seeded = accounts ?? [{ name: "Mistral Vibe" }, { name: "Alpha" }]
  writeFileSync(
    configPath,
    `{
  "plugins": [
    {
      "package": "@aiprimitivesstudio/opencode-mistral-vibe@latest",
      "options": {
        "accounts": [${seeded.map((entry) => `{ "name": ${JSON.stringify(entry.name)} }`).join(", ")}]
      }
    }
  ]
}
`,
    "utf8",
  )
  const realVibe = join(homedir(), ".vibe")
  const tempVibe = join(home, ".vibe")
  const map = (raw) => {
    const target = String(raw)
    return target.startsWith(realVibe) ? join(tempVibe, relative(realVibe, target)) : target
  }
  _setAccountsEditDeps({
    home,
    cwd,
    env: {},
    existsSync: (target) => existsSync(map(target)),
    readFileSync: (target, options) => readFileSync(map(target), options),
    writeFileSync: (target, data, options) => writeFileSync(map(target), data, options),
    renameSync: (from, to) => renameSync(map(from), map(to)),
    copyFileSync: (from, to, mode) => copyFileSync(map(from), map(to), mode),
  })
  return {
    home,
    configPath,
    restore: () => {
      _setAccountsEditDeps(undefined)
      rmSync(home, { recursive: true, force: true })
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

test("the accounts command registers beside the six with the merged description", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(command(ctx, "opencode-mistral-vibe:accounts").description, ACCOUNTS_DESCRIPTION)
    assert.equal(ctx.calls.commands.length, 9, "nine commands are registered in total")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: a bare run steers ONE usage message listing all four verbs and the configured accounts", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "   " },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(
      steered.text.includes(
        "Usage: /opencode-mistral-vibe:accounts add <name> [--copy-login] | remove <name> [--delete-credentials] | rename <old> <new> | login <name>.",
      ),
      "the usage lists all four verbs with the D1 arg shape, --copy-login on add",
    )
    assert.ok(steered.text.includes("Configured accounts: Mistral Vibe, Alpha."), "the configured accounts are listed")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: add with a new name edits the config itself, steers the confirmation AND launches the guided sign-in for the derived draft", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50, // the launch never resolves - the abandoned store poll must still end quickly
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
      // Never resolves: the launch call IS the assertion, and no completion
      // steer can race the single-message assertion below.
      await new Promise(() => {})
    },
    read: async () => "EMPTY-STORE",
  })
  const isolated = isolateAccountsEdit()
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add Studio" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation (the confirmation)")
      const steered = ctx.calls.prompts[0]
      assert.equal(steered.sessionID, "ses_test")
      assert.equal(steered.delivery, "steer")
      assert.ok(steered.text.includes("is added"), "the confirmation says the account is added")
      assert.ok(steered.text.includes(isolated.configPath), "the REAL config path is named")
      assert.match(steered.text, /opencode\.json\.bak-accounts-/, "the timestamped backup is named")
      assert.ok(
        !steered.text.includes("set the `accounts` array"),
        "no edit instruction - the command performed the edit itself",
      )
      assert.ok(!/"main"/.test(steered.text), "the confirmation is all-named - no main anywhere")
      assert.ok(steered.text.includes(RELOAD_RESTART), "the pinned D3 reload/restart wording appears verbatim")
      assert.ok(steered.text.includes("launching now"), "the chain says the guided login is launching now")
      assert.ok(steered.text.includes("as studio/<model>"), "the chain names the account's model namespace")
      // The config file itself: the COMPLETE all-named array, every existing
      // account in configured order, the new entry last, spliced in place.
      const after = readFileSync(isolated.configPath, "utf8")
      assert.ok(
        after.includes('"accounts": [{ "name": "Mistral Vibe" }, { "name": "Alpha" }, { "name": "Studio" }]'),
        "the complete all-named array is written in place",
      )
      assert.equal(launches.length, 1, "the add verb launches the guided sign-in immediately")
      assert.deepEqual(
        launches[0].argv,
        ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
        "the launch argv is the interpreter + the shipped headless driver (never the vibe TUI)",
      )
      assert.equal(launches[0].env.VIBE_CLI_OIDC_ENABLED, "1")
      assert.equal(launches[0].env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring")
      assert.equal(
        launches[0].env.VIBE_FILE_KEYRING_PATH,
        STORE_STUDIO,
        "onboardLogin got the AD-HOC account derived from the name (its own store)",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
    isolated.restore()
  }
})

test("the accounts command: add with an already-configured name steers the accounts-login pointer and never launches", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 20,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
    },
    read: async () => "UNCHANGED",
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add alpha" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes("already configured"), "the idempotent path is recognized")
      assert.ok(
        steered.text.includes("/opencode-mistral-vibe:accounts login Alpha"),
        "the steer points at the login verb for the configured name",
      )
      assert.ok(!steered.text.includes('{ "name"'), "the no-edit path carries no edit instruction")
      await sleep(50)
      assert.equal(ctx.calls.prompts.length, 1, "no follow-up steer arrives")
      assert.equal(launches.length, 0, "the idempotent path does NOT launch the guided sign-in")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: add with --copy-login copies the original store BEFORE the guided sign-in and steers the real outcome", async () => {
  const { _setLoginDeps, _setCopyDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const { originalStorePath } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const order = []
  const copies = []
  const launches = []
  const source = originalStorePath()
  _setCopyDeps({
    exists: async (path) => {
      order.push(`copy:exists:${path === source ? "source" : "target"}`)
      return path === source
    },
    read: async (path) => {
      order.push("copy:read")
      assert.equal(path, source, "only the original store is ever read")
      return Buffer.from("ORIGINAL-LOGIN")
    },
    write: async (path, bytes) => {
      order.push("copy:write")
      copies.push({ kind: "write", path, bytes })
    },
    rename: async (from, to) => {
      order.push("copy:rename")
      copies.push({ kind: "rename", from, to })
    },
  })
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      order.push("launch")
      launches.push({ argv, env })
      await new Promise(() => {})
    },
    read: async () => "EMPTY-STORE",
  })
  const isolated = isolateAccountsEdit()
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add Studio --copy-login" },
        delivery: "steer",
      })
      const steered = ctx.calls.prompts[0]
      assert.ok(
        steered.text.includes("The --copy-login copy succeeded"),
        "the steer reports the REAL copy outcome inline, got:\n" + steered.text,
      )
      assert.ok(
        steered.text.includes(`into the new account's own store at ${STORE_STUDIO}`),
        "the outcome names the new account's own store",
      )
      assert.ok(
        steered.text.includes("never modified, moved or deleted"),
        "the read-only promise rides the outcome line",
      )
      assert.equal(launches.length, 1, "the guided sign-in still launches after the copy")
      assert.equal(
        launches[0].env.VIBE_FILE_KEYRING_PATH,
        STORE_STUDIO,
        "the sign-in targets the new account's own store",
      )
      // The copy ran BEFORE the sign-in launch, and it landed ATOMICALLY: the
      // bytes went to a temp file renamed onto the target, never the source.
      const firstLaunch = order.indexOf("launch")
      const lastCopy = Math.max(
        order.lastIndexOf("copy:rename"),
        order.lastIndexOf("copy:write"),
        order.lastIndexOf("copy:read"),
      )
      assert.ok(lastCopy > -1, "the copy ran at all")
      assert.ok(firstLaunch > lastCopy, `the copy runs BEFORE the sign-in launch, got: ${order.join(" -> ")}`)
      const rename = copies.find((entry) => entry.kind === "rename")
      assert.equal(rename.to, STORE_STUDIO, "the copy lands on the new account's own store")
      assert.notEqual(rename.from, source, "the original store is never the rename target")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
    _setCopyDeps(undefined)
    isolated.restore()
  }
})

test("the accounts command: add with --copy-login steers the real fs error and still launches the sign-in", async () => {
  const { _setLoginDeps, _setCopyDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const launches = []
  _setCopyDeps({
    exists: async () => {
      throw new Error("EACCES: permission denied reading the original store")
    },
  })
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
      await new Promise(() => {})
    },
    read: async () => "EMPTY-STORE",
  })
  const isolated = isolateAccountsEdit()
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add Studio --copy-login" },
        delivery: "steer",
      })
      const steered = ctx.calls.prompts[0]
      assert.ok(
        steered.text.includes("The --copy-login copy failed: EACCES: permission denied reading the original store"),
        "the caught fs failure's REAL cause rides the steer (never masked)",
      )
      assert.equal(launches.length, 1, "a failed copy never blocks the guided sign-in")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
    _setCopyDeps(undefined)
    isolated.restore()
  }
})

test("the accounts command: add WITHOUT the flag runs NO copy code at all (the idempotent path never copies either)", async () => {
  const { _setLoginDeps, _setCopyDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const copies = []
  const launches = []
  _setCopyDeps({
    exists: async (path) => {
      copies.push(path)
      return false
    },
    read: async () => {
      copies.push("read")
      return Buffer.from("X")
    },
    write: async (path) => {
      copies.push(path)
    },
    rename: async (from, to) => {
      copies.push({ from, to })
    },
  })
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
    },
    read: async () => "UNCHANGED",
  })
  const isolated = isolateAccountsEdit()
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      // A new name WITHOUT the flag: no copy code may run at all.
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add Studio" },
        delivery: "steer",
      })
      let steered = ctx.calls.prompts[0]
      assert.ok(!steered.text.includes("--copy-login"), "no copy wording appears without the flag")
      assert.equal(copies.length, 0, "no copy code ran at all without the flag")
      assert.equal(launches.length, 1, "the sign-in launches on the plain add path")
      // The idempotent path WITH the flag: the copy is skipped there too.
      copies.length = 0
      launches.length = 0
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add alpha --copy-login" },
        delivery: "steer",
      })
      steered = ctx.calls.prompts.at(-1)
      assert.ok(steered.text.includes("already configured"), "the idempotent path is recognized")
      assert.equal(copies.length, 0, "the idempotent path skips the copy entirely")
      assert.equal(launches.length, 0, "the idempotent path does not launch the sign-in")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
    _setCopyDeps(undefined)
    isolated.restore()
  }
})

test("the accounts command: add with a reserved-id name steers the real validation cause", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "add auto" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.startsWith("The account cannot be added: "), "the failure names itself")
    assert.ok(
      steered.text.includes('derives the reserved namespace "auto"'),
      "the real cause names the reserved namespace",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: remove with an unknown name steers the real cause with the configured accounts", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "remove Ghost" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes('Unknown account "Ghost"'), "the real cause")
    assert.ok(steered.text.includes("Configured accounts: Mistral Vibe, Alpha."), "the configured accounts are listed")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: remove with a found name edits the config itself and steers the keep-by-default confirmation", async () => {
  const isolated = isolateAccountsEdit()
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "remove Alpha" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes("is removed"), "the confirmation says the account is removed")
      assert.ok(steered.text.includes(isolated.configPath), "the REAL config path is named")
      assert.ok(steered.text.includes(STORE_ALPHA), "the kept credential store path is named")
      assert.ok(steered.text.includes("KEPT"), "the store is kept by default")
      assert.ok(!/delete the file/i.test(steered.text), "no deletion instruction without the flag")
      assert.ok(steered.text.includes("catalog:mistral-vibe-alpha"), "the stored catalog keys are documented")
      const after = readFileSync(isolated.configPath, "utf8")
      assert.ok(after.includes('"accounts": [{ "name": "Mistral Vibe" }]'), "the remaining array is written")
      assert.ok(!after.includes('"Alpha"'), "the removed account is gone from the config")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    isolated.restore()
  }
})

test("the accounts command: remove with --delete-credentials steers the agent-side deletion instruction", async () => {
  const isolated = isolateAccountsEdit()
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "remove Alpha --delete-credentials" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes(STORE_ALPHA), "the deletion names the store path")
    assert.ok(steered.text.includes("explicitly confirms"), "the deletion waits for the user's explicit confirmation")
    assert.ok(steered.text.includes("permission"), "opencode's permission machinery gates it")
    assert.ok(steered.text.includes("never deletes"), "the plugin itself never deletes credential stores")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
    isolated.restore()
  }
})

test("the accounts command: rename edits the config AND moves the store file itself, steering the confirmation", async () => {
  const isolated = isolateAccountsEdit()
  try {
    // Seed the account's own store inside the mapped temp home: the rename
    // verb moves the store file itself, never a real one.
    mkdirSync(join(isolated.home, ".vibe"), { recursive: true })
    writeFileSync(join(isolated.home, ".vibe", "file_keyring.alpha.json"), "STORE-BYTES", "utf8")
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "rename Alpha Studio" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes("is renamed to"), "the rename is confirmed")
      assert.ok(steered.text.includes(isolated.configPath), "the REAL config path is named")
      assert.ok(
        steered.text.includes(STORE_ALPHA) && steered.text.includes(STORE_STUDIO),
        "both exact store paths are named",
      )
      assert.ok(steered.text.includes("mistral-vibe-alpha becomes mistral-vibe-studio"), "both account ids are named")
      assert.ok(
        steered.text.includes("mistral-vibe/alpha/<model> becomes mistral-vibe/studio/<model>"),
        "the namespace consequence is stated for the named account",
      )
      assert.ok(steered.text.includes(RELOAD_RESTART), "the pinned D3 reload/restart wording appears verbatim")
      const after = readFileSync(isolated.configPath, "utf8")
      assert.ok(!after.includes('"Alpha"'), "the old name is gone from the config")
      assert.ok(after.includes('{ "name": "Studio" }'), "the new name is in the config")
      assert.ok(
        !existsSync(join(isolated.home, ".vibe", "file_keyring.alpha.json")) &&
          existsSync(join(isolated.home, ".vibe", "file_keyring.studio.json")),
        "the store file was moved by the command itself",
      )
      assert.equal(
        readFileSync(join(isolated.home, ".vibe", "file_keyring.studio.json"), "utf8"),
        "STORE-BYTES",
        "the store bytes are unchanged by the move",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    isolated.restore()
  }
})

test("the accounts command: add falls back to the agent steer with the REAL cause when the config edit cannot be staged", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
      await new Promise(() => {})
    },
    read: async () => "EMPTY-STORE",
  })
  // The config on disk does not match the configured accounts (the anchor
  // check): staging must refuse, the fallback steer carries the instruction
  // AND the real cause, the sign-in still launches, nothing is written.
  const isolated = isolateAccountsEdit([{ name: "Mistral Vibe" }, { name: "Alpha" }, { name: "Zeta" }])
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "add Studio" },
        delivery: "steer",
      })
      const steered = ctx.calls.prompts[0]
      assert.ok(
        steered.text.includes("set the `accounts` array of the opencode-mistral-vibe plugin options"),
        "the fallback carries the agent-steer instruction",
      )
      assert.ok(
        steered.text.includes("The automatic config edit could not be applied:"),
        "the fallback names the failed programmatic edit",
      )
      assert.ok(
        steered.text.includes("does not match the configured accounts"),
        "the REAL staging cause rides the message (never masked)",
      )
      assert.ok(
        readFileSync(isolated.configPath, "utf8").includes('"Zeta"'),
        "the file is untouched - staging wrote nothing",
      )
      assert.equal(launches.length, 1, "the sign-in still launches on the fallback path")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
    isolated.restore()
  }
})

test("the accounts command: remove falls back to the agent steer with the real cause when no config defines the accounts", async () => {
  const isolated = isolateAccountsEdit()
  rmSync(isolated.configPath, { force: true })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "remove Alpha" },
        delivery: "steer",
      })
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes('{ "name": "Alpha" }'), "the exact fragment to remove (the steer)")
      assert.ok(
        steered.text.includes(
          "The automatic config edit could not be applied: no config file defines the opencode-mistral-vibe accounts array",
        ),
        "the real staging failure rides the fallback (never masked)",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    isolated.restore()
  }
})

test("the accounts command: rename falls back to the agent steer when the credential store is missing (nothing half-happens)", async () => {
  const isolated = isolateAccountsEdit()
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "rename Alpha Studio" },
        delivery: "steer",
      })
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes("To rename the Vibe account"), "the fallback carries the rename instruction")
      assert.ok(
        steered.text.includes(
          "The automatic config edit could not be applied: the account's credential store was not found at",
        ),
        "the real store-move failure rides the message (never masked)",
      )
      assert.ok(
        readFileSync(isolated.configPath, "utf8").includes('"Alpha"'),
        "the config is untouched - the staged edit was never applied",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    isolated.restore()
  }
})

test("the accounts command: rename rolls the store file BACK when the config apply fails (never half-renamed)", async () => {
  const isolated = isolateAccountsEdit()
  const realVibe = join(homedir(), ".vibe")
  const tempVibe = join(isolated.home, ".vibe")
  const map = (raw) => {
    const target = String(raw)
    return target.startsWith(realVibe) ? join(tempVibe, relative(realVibe, target)) : target
  }
  mkdirSync(tempVibe, { recursive: true })
  writeFileSync(join(tempVibe, "file_keyring.alpha.json"), "STORE-BYTES", "utf8")
  // Fail the atomic write AFTER staging: the store file is already moved, so
  // the rollback must move it back before steering the fallback.
  _setAccountsEditDeps({
    home: isolated.home,
    cwd: join(tmpdir(), "accedit-cwd-"),
    env: {},
    existsSync: (target) => existsSync(map(target)),
    readFileSync: (target, options) => readFileSync(map(target), options),
    writeFileSync: (target, data, options) => {
      if (String(target).endsWith(".tmp-accounts")) throw new Error("EACCES: disk on fire")
      writeFileSync(map(target), data, options)
    },
    renameSync: (from, to) => renameSync(map(from), map(to)),
    copyFileSync: (from, to, mode) => copyFileSync(map(from), map(to), mode),
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "rename Alpha Studio" },
        delivery: "steer",
      })
      const steered = ctx.calls.prompts[0]
      assert.ok(
        steered.text.includes("The automatic config edit could not be applied:"),
        "the real apply failure rides the fallback",
      )
      assert.ok(steered.text.includes("EACCES: disk on fire"), "the REAL cause, never masked")
      assert.ok(steered.text.includes("the credential store was moved back to"), "the rollback is reported")
      assert.ok(
        existsSync(join(tempVibe, "file_keyring.alpha.json")) &&
          !existsSync(join(tempVibe, "file_keyring.studio.json")),
        "the store file was rolled BACK - the rename never half-happens",
      )
      assert.ok(
        readFileSync(isolated.configPath, "utf8").includes('"Alpha"'),
        "the config write failed atomically - the original is untouched",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    isolated.restore()
  }
})

test("the accounts command: rename to an invalid new name steers the real cause", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "rename Alpha auto" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.startsWith("The account cannot be renamed: "), "the failure names itself")
    assert.ok(
      steered.text.includes('derives the reserved namespace "auto"'),
      "the real cause names the reserved namespace",
    )
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("an accounts assembly failure steers exactly ONE message carrying the real error", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: undefined,
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer even when the assembly fails")
    assert.ok(
      ctx.calls.prompts[0].text.startsWith("The accounts instruction could not be assembled: "),
      "the failure names itself",
    )
    assert.ok(ctx.calls.prompts[0].text.includes("reading 'text'"), "the steered failure carries the real cause")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the accounts command's login verb (the merged former login command) ---

test("the accounts command: login with a named account launches the guided sign-in into its own store", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  let reads = 0
  const launches = []
  const authUrl = "https://auth.mistral.ai/authorize?client_id=vibe&redirect_uri=http%3A%2F%2F127.0.0.1%3A8766"
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env, onAuthUrl) => {
      launches.push({ argv, env })
      onAuthUrl?.(authUrl)
    },
    read: async () => (reads++ === 0 ? "OLD-LOGIN" : "NEW-LOGIN"),
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Alpha" },
        delivery: "steer",
      })
      assert.ok(ctx.calls.prompts.length >= 1, "the command steers its guidance into the session")
      assert.ok(ctx.calls.prompts[0].text.includes("browser"), "the guidance says the browser is opening")
      assert.ok(!/backed up/.test(ctx.calls.prompts[0].text), "no backup language - nothing is backed up")
      await poll(() => ctx.calls.prompts.length >= 3, { timeoutMs: 10_000 })
      const relay = ctx.calls.prompts[1]
      assert.ok(
        relay.text.includes("browser") && relay.text.includes(authUrl),
        `the relay says the browser is opening AND hands over the auth URL, got: ${relay.text}`,
      )
      assert.match(ctx.calls.prompts.at(-1).text, /added/, "the completion message lands in the session")
      assert.equal(launches.length, 1, "the plugin launched the guided sign-in ITSELF (the headless driver)")
      assert.deepEqual(
        launches[0].argv,
        ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
        "the launch argv is the interpreter + the shipped driver",
      )
      const env = launches[0].env
      assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
      assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring", "the file keyring is selected")
      assert.ok(
        (env.PYTHONPATH ?? "").includes("dist"),
        "the keyring backend is importable from the runtime's compiled dist directory",
      )
      assert.ok(
        (env.VIBE_FILE_KEYRING_PATH ?? "").includes("file_keyring.alpha.json"),
        "the login writes DIRECTLY to the Alpha account's store",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: login with the formerly-default name writes into that account's OWN store", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  let reads = 0
  const launches = []
  const authUrl = "https://auth.mistral.ai/authorize?client_id=vibe"
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env, onAuthUrl) => {
      launches.push({ argv, env })
      onAuthUrl?.(authUrl)
    },
    read: async () => (reads++ === 0 ? "OLD-LOGIN" : "NEW-LOGIN"),
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Mistral Vibe" },
        delivery: "steer",
      })
      // ALL-NAMED: every account gets the same named-account steer - the login
      // is written DIRECTLY to the account's own store, never the original one.
      assert.match(
        ctx.calls.prompts[0].text,
        /Adding "Mistral Vibe"\./,
        "the uniform named-account wording names the account",
      )
      assert.ok(
        ctx.calls.prompts[0].text.includes("written DIRECTLY to"),
        "the steer says the login is written directly to the account's own store",
      )
      assert.ok(
        !/original ~\/\.vibe store|the original/.test(ctx.calls.prompts[0].text),
        "no original-store wording exists anywhere",
      )
      await poll(() => ctx.calls.prompts.length >= 3, { timeoutMs: 10_000 })
      assert.ok(ctx.calls.prompts[1].text.includes(authUrl), "the auth URL is relayed for this account too")
      assert.match(ctx.calls.prompts.at(-1).text, /added/, "the account completes with the uniform wording")
      assert.equal(launches.length, 1)
      assert.ok(
        (launches[0].env.VIBE_FILE_KEYRING_PATH ?? "").includes("file_keyring.mistral-vibe.json"),
        "the login writes into the account's OWN store (file_keyring.mistral-vibe.json)",
      )
      assert.equal(
        launches[0].env.PYTHON_KEYRING_BACKEND,
        "vibe_file_keyring.FileKeyring",
        "the file-keyring backend applies to every account alike",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: login with an unknown name steers the creation proposal and never launches the sign-in", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 20,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
    },
    read: async () => "UNCHANGED",
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Ghost" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
      const steered = ctx.calls.prompts[0]
      assert.ok(steered.text.includes('Account "Ghost" is not configured'), "the unknown account is named")
      assert.ok(
        steered.text.includes("/opencode-mistral-vibe:accounts add Ghost"),
        "the proposal names the accept command (the add verb performs both)",
      )
      assert.ok(
        steered.text.includes("nothing has been changed"),
        "the reject path is doing nothing and the message says so",
      )
      await sleep(50)
      assert.equal(ctx.calls.prompts.length, 1, "no follow-up steer arrives - the proposal is the whole answer")
      assert.equal(launches.length, 0, "a proposal must NOT launch the guided sign-in")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: a timed-out login steers the timeout confirmation pointing at the login verb", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 30,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async () => {},
    read: async () => "UNCHANGED",
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Alpha" },
        delivery: "steer",
      })
      await poll(() => ctx.calls.prompts.length >= 2, { timeoutMs: 10_000 })
      assert.match(
        ctx.calls.prompts.at(-1).text,
        /Timed out waiting for the login for "Alpha"/,
        "the timeout is stated",
      )
      assert.match(
        ctx.calls.prompts.at(-1).text,
        /Run \/opencode-mistral-vibe:accounts login Alpha again when ready\./,
        "the re-run pointer names the login verb",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: a failed guided login steers the real cause and changes nothing (named account)", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50, // the abandoned store poll (the fail-fast rejection) must end quickly
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async () => {
      throw new Error("The sign-in driver exited with code 1.\nInteractive mode needs a terminal")
    },
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Alpha" },
        delivery: "steer",
      })
      await poll(() => ctx.calls.prompts.length >= 2, { timeoutMs: 10_000 })
      const text = ctx.calls.prompts.at(-1).text
      assert.match(
        text,
        /The onboarding for "Alpha" failed: The sign-in driver exited with code 1\./,
        "the real cause and the no-change guarantee steer together",
      )
      assert.ok(
        text.includes("Interactive mode needs a terminal"),
        "the captured REAL error tail is in the failure message (never a mask)",
      )
      assert.ok(text.includes("Nothing was changed."), "the no-change guarantee is stated")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: a failed guided login steers the real cause and changes nothing (the uniform failure label)", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50, // the abandoned store poll (the fail-fast rejection) must end quickly
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async () => {
      throw new Error("spawn exploded")
    },
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Mistral Vibe" },
        delivery: "steer",
      })
      await poll(() => ctx.calls.prompts.length >= 2, { timeoutMs: 10_000 })
      // ALL-NAMED: one uniform failure label - the same wording for every
      // account, no per-account branch anywhere.
      assert.match(
        ctx.calls.prompts.at(-1).text,
        /The onboarding for "Mistral Vibe" failed: spawn exploded\. Nothing was changed\./,
        "the uniform failure label carries the real cause and the no-change guarantee",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the accounts command: the login verb rejects --copy-login with a clear usage message and never launches", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 20,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env) => {
      launches.push({ argv, env })
    },
    read: async () => "UNCHANGED",
  })
  try {
    const ctx = accountsContext()
    const teardown = await plugin.setup(ctx)
    try {
      await command(ctx, "opencode-mistral-vibe:accounts").execute({
        sessionID: "ses_test",
        prompt: { text: "login Alpha --copy-login" },
        delivery: "steer",
      })
      assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
      const steered = ctx.calls.prompts[0]
      assert.ok(
        steered.text.includes("The --copy-login flag belongs to the add verb"),
        "the rejection names the flag's own verb, got:\n" + steered.text,
      )
      assert.ok(
        steered.text.includes("/opencode-mistral-vibe:accounts add <name> [--copy-login]"),
        "the rejection shows the add verb's flag shape",
      )
      assert.ok(
        steered.text.includes("/opencode-mistral-vibe:accounts login <name>"),
        "the rejection points at the login verb's real shape",
      )
      await sleep(50)
      assert.equal(ctx.calls.prompts.length, 1, "no follow-up steer arrives")
      assert.equal(launches.length, 0, "the rejected flag never launches the guided sign-in")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("source pin: copyOriginalStoreOnce's only production call site is the add verb's --copy-login flag branch", async () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  const calls = [...source.matchAll(/copyOriginalStoreOnce\(/g)]
  assert.equal(calls.length, 1, "exactly one production call site of copyOriginalStoreOnce in src/index.ts")
  const callAt = calls[0].index
  const addAt = source.indexOf('parsed.verb === "add"')
  const removeAt = source.indexOf('parsed.verb === "remove"')
  assert.ok(addAt > -1 && removeAt > -1, "the add and remove verb branches exist in the wiring")
  assert.ok(
    addAt < callAt && callAt < removeAt,
    "the call site lives inside the add verb's branch (before the remove branch)",
  )
  const guardAt = source.indexOf("if (parsed.copyLogin)")
  assert.ok(
    guardAt > addAt && guardAt < callAt,
    "the call is guarded by the parsed.copyLogin flag between the branch start and the call",
  )
})

test("source pin: src/index.ts carries no .main property access outside comments", async () => {
  const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8")
  // Strip comments (block, then line): only code remains, and no main
  // special case may survive in it.
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n")
  assert.ok(!/\.main\b/.test(stripped), "the all-named index.ts never reads a main flag - no account is ever special")
})

// --- credential-death DETECTION (plan-credential-death-toast, index surface) ---
// The refresh's probe failure must, beyond the existing honest needs_auth
// status, RECORD the death in the shared "credential-death" store (per-account
// entries of { id, name, at, lastNotifiedAt } - the shape the TUI/GUI toasts
// read), and a subsequent healthy probe must clear the entry.

test("a credential-death probe failure lands needs_auth AND records the death in the credential-death store", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "credential-dead"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.status.some((entry) => entry.status !== undefined), {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "the needs_auth status",
    })
    assert.equal(
      ctx.calls.status.at(-1).status.status,
      "needs_auth",
      "the existing honest needs_auth behavior is unchanged",
    )
    assert.match(
      ctx.calls.status.at(-1).status.message,
      /reauthentication_required/,
      "the status message carries the real cause",
    )
    const deaths = ctx.calls.storageSet.filter((entry) => entry.key === "credential-death")
    assert.ok(deaths.length >= 1, "the detection must write the credential-death store, got none")
    const recorded = deaths.at(-1).value["mistral-vibe"]
    assert.ok(recorded, "the death entry is keyed by the account's id")
    assert.equal(recorded.id, "mistral-vibe", "the death entry names the account's id")
    assert.equal(recorded.name, "Mistral Vibe", "the death entry names the account's display name")
    assert.equal(typeof recorded.at, "number", "the death entry carries its timestamp")
    assert.equal(recorded.lastNotifiedAt, undefined, "a fresh death starts never-notified")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a subsequent healthy probe clears the recorded credential death", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "credential-dead"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.storageSet.some((entry) => entry.key === "credential-death"), {
      timeoutMs: 10_000,
      intervalMs: 25,
      label: "the recorded death",
    })
    delete process.env.FAKE_BRIDGE_SCENARIO
    ctx.queue.push({ type: "credential.switched", data: { integrationID: "mistral-vibe" } })
    await poll(
      () => {
        const latest = ctx.calls.storageSet.filter((entry) => entry.key === "credential-death").at(-1)
        return latest !== undefined && (latest.value === undefined || latest.value["mistral-vibe"] === undefined)
      },
      {
        timeoutMs: 10_000,
        intervalMs: 25,
        label: "the healthy probe clearing the recorded death",
      },
    )
    const last = ctx.calls.storageSet.filter((entry) => entry.key === "credential-death").at(-1)
    assert.ok(last, "the healthy probe must touch the credential-death store to clear it")
    const cleared = last.value === undefined || last.value["mistral-vibe"] === undefined
    assert.ok(cleared, "the account's death entry must be gone after a healthy probe")
    assert.equal(ctx.calls.status.at(-1).status, undefined, "the healthy probe reports the authenticated state again")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the /connect card as a real OAuth login (connect.md decision 2026-12-19) ---
// Each account's card must: read as an ACCOUNT of the one provider, carry a
// real oauth method (authorize/refresh/label - never the `external` method
// that stacked a credential row per click), relay the headless driver's URL
// and resolve the oauth credential when the store lands the sign-in.

test("the account card reads as an account of the one provider and registers a real oauth login", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    assert.deepEqual(
      ctx.calls.integrationUpdates.map((entry) => entry.target.name),
      ["Mistral Vibe \u00b7 A", "Mistral Vibe \u00b7 B"],
      "cards read as accounts of one provider, not as providers",
    )
    const method = ctx.calls.methodUpdate
    assert.equal(method.integrationID, "mistral-vibe-b")
    assert.equal(method.method.type, "oauth", "a real oauth method, never the stacking external one")
    assert.equal(method.method.id, "vibe-login")
    assert.equal(typeof method.authorize, "function")
    assert.equal(typeof method.refresh, "function")
    assert.equal(typeof method.label, "function")
    assert.equal(method.label(), "B", "the credential label is the stable account name")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the card's authorize relays the driver URL and resolves the oauth credential", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  let reads = 0
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 2000,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async (argv, env, onAuthUrl) => {
      onAuthUrl("https://auth.mistral.example/session/abc")
    },
    read: async () => (reads++ === 0 ? "BEFORE" : "AFTER"),
  })
  try {
    const ctx = mockContext({
      connection: CONNECTION,
      options: { python: vibePython(), accounts: [{ name: "A" }] },
    })
    const teardown = await plugin.setup(ctx)
    try {
      const authorization = await ctx.calls.methodUpdate.authorize({})
      assert.equal(authorization.url, "https://auth.mistral.example/session/abc")
      assert.equal(authorization.mode, "auto")
      assert.equal(typeof authorization.instructions, "string")
      assert.ok(authorization.instructions.includes("A"), "the instructions name the account")
      const credential = await authorization.callback
      assert.equal(credential.type, "oauth")
      assert.equal(credential.methodID, "vibe-login")
      assert.equal(credential.metadata.account, "A")
      assert.equal(credential.metadata.store, join(homedir(), ".vibe", "file_keyring.a.json"))
      assert.ok(credential.expires > Date.now(), "the credential carries a future re-verification time")
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the card's authorize surfaces a failed driver with its real cause", async () => {
  const { _setLoginDeps } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 2000,
    loginArgv: () => ["C:/py/python.exe", "C:/plugin/src/oidc_login.py"],
    launch: async () => {
      throw new Error("driver exploded: invalid client id")
    },
    read: async () => "SAME",
  })
  try {
    const ctx = mockContext({
      connection: CONNECTION,
      options: { python: vibePython(), accounts: [{ name: "A" }] },
    })
    const teardown = await plugin.setup(ctx)
    try {
      await assert.rejects(ctx.calls.methodUpdate.authorize({}), /driver exploded: invalid client id/)
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the card's refresh re-verifies the store and names it honestly when gone", async () => {
  const { _setStoreProbe } = await import("../src/index.ts")
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const refresh = ctx.calls.methodUpdate.refresh
    const credential = {
      type: "oauth",
      methodID: "vibe-login",
      refresh: "vibe-keyring:a",
      access: "vibe-oidc",
      expires: 1,
      metadata: { account: "A" },
    }
    _setStoreProbe(async () => true)
    const renewed = await refresh(credential)
    assert.ok(renewed.expires > Date.now(), "a live store extends the re-verification time")
    _setStoreProbe(async () => false)
    await assert.rejects(refresh(credential), /file_keyring\.a\.json/)
  } finally {
    _setStoreProbe(undefined)
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})
