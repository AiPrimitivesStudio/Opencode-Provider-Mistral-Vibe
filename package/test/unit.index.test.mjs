import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { poll, sleep } from "./helpers.mjs"

// setup() is driven with a mocked opencode context; the bridge probe runs
// against the scripted fake bridge so refresh() is exercised end to end.
delete process.env.FAKE_BRIDGE_SCENARIO

const { vibePython } = await import("./helpers.mjs")
const { resolveConfig } = await import("../src/config.ts")
const { configure } = await import("../src/process.ts")
configure({
  bridge: fileURLToPath(new URL("./fixtures/fake-bridge.py", import.meta.url)),
  config: resolveConfig({ python: vibePython() }),
})

const plugin = (await import("../src/index.ts")).default
const { autoState, recordBudget, resetAutoState } = await import("../src/auto.ts")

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
    methodUpdate: null,
  }
  const queue = []
  const makeEditor = () => ({
    add: (entry) => {
      calls.providerAdd = entry
      calls.adds.push(entry)
    },
  })
  let transform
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
        key.startsWith("catalog") ? saved : key === "update" ? { lastCheck: Date.now() } : undefined,
      set: async (key, value) => calls.storageSet.push({ key, value }),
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
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(ctx.calls.providerAdd.info.name, "Mistral Vibe")
    assert.ok(
      ctx.calls.providerAdd.models.some((model) => model.id === "fake-model"),
      "after the probe refreshes, the registered models must come from the bridge catalog",
    )
    assert.equal(ctx.calls.integrationUpdate.id, "mistral-vibe")
    assert.equal(ctx.calls.integrationUpdate.target.name, "Mistral Vibe")
    assert.equal(ctx.calls.methodUpdate.integrationID, "mistral-vibe")
    assert.equal(ctx.calls.hooks.length, 1)
    assert.equal(ctx.calls.reloads, 1, "refresh must reload the provider")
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
  const ctx = mockContext({ saved, connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.ok(
      ctx.calls.adds[0].models.some((model) => model.id === "saved-model"),
      "the stored catalog must register first",
    )
  } finally {
    await teardown()
  }
})

test("an unreadable stored catalog falls back to an empty one", async () => {
  const ctx = mockContext({ saved: { nonsense: true }, connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.deepEqual(ctx.calls.adds[0].models, [])
  } finally {
    await teardown()
  }
})

test("refresh marks the connection needs_auth when no model is authenticated", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "unauthenticated-catalog"
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(ctx.calls.status.at(-1).status.status, "needs_auth")
    assert.match(ctx.calls.status.at(-1).status.message, /not logged in/)
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("needs_auth names the plugin's /login command and the account, never the binary", async () => {
  const root = join(tmpdir(), `vibe-hint-${process.pid}`)
  const dir = join(root, "3.1.3")
  const binDir = process.platform === "win32" ? "Scripts" : "bin"
  const exe = process.platform === "win32" ? "python.exe" : "python"
  const vibe = process.platform === "win32" ? "vibe.exe" : "vibe"
  mkdirSync(join(dir, binDir), { recursive: true })
  writeFileSync(join(dir, binDir, exe), "")
  writeFileSync(join(dir, "opencode-runtime.json"), JSON.stringify({ version: "3.1.3" }))
  const { configure: configureRuntime } = await import("../src/runtime.ts")
  configureRuntime({ base: root })
  process.env.FAKE_BRIDGE_SCENARIO = "unauthenticated-catalog"
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const message = ctx.calls.status.at(-1).status.message
    assert.match(message, /not logged in/)
    assert.ok(
      message.includes("/opencode-mistral-vibe:login Mistral Vibe"),
      `the needs_auth message must name the plugin's /login command with the account, got: ${message}`,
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
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(ctx.calls.status.at(-1).status.status, "needs_auth")
    assert.equal(ctx.calls.status.at(-1).status.message, "boom from fake bridge")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("refresh runs again when the credential is switched", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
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
  const ctx = mockContext({ connection: CONNECTION })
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
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const models = ctx.calls.providerAdd.models
    const priced = models.find((model) => model.id === "zai-glm-5-3-flash")
    assert.ok(priced, "the priced fixture model must be registered")
    assert.equal(priced.cost.length, 1, "a model with a bridge-fetched price must report a cost")
    assert.equal(priced.cost[0].input, 0.15, "the cost comes from the catalog event's live price, not a static table")
    assert.deepEqual(
      priced.variants.map((variant) => variant.settings.effort),
      ["low", "high"],
    )
    const filtered = models.find((model) => model.id === "deepseek-v4-1-flash-1017")
    assert.ok(filtered, "the fallback fixture model must be registered")
    assert.equal(filtered.cost.length, 1, "the deepseek fixture model carries its live price too")
    assert.equal(filtered.cost[0].input, 0.3)
    assert.deepEqual(
      filtered.variants.map((variant) => variant.settings.effort),
      ["low", "high"],
      "a refused effort level must be filtered from the offered variants",
    )
    const free = models.find((model) => model.id === "zai-glm-5-3-flash-vibe-free")
    assert.ok(free, "the free-tier fixture model must be registered")
    assert.equal(free.cost.length, 1, "the named free tier reports an explicit zero cost")
    assert.equal(free.cost[0].input, 0)
    const unpriced = models.find((model) => model.id === "fake-model")
    assert.ok(unpriced, "the unpriced fixture model must be registered")
    assert.equal(unpriced.cost.length, 0, "a model with no fetched price reports no cost (blank, never free)")
    const hidden = models.find((model) => model.id === "hidden-model")
    assert.ok(hidden, "the hidden fixture model must be registered")
    assert.equal(hidden.enabled, false, "a hidden model must be registered disabled")
    assert.equal(
      models.find((model) => model.id === "fake-model").enabled,
      true,
      "a non-hidden model must be registered enabled",
    )
  } finally {
    await teardown()
  }
})

test("concurrent refreshes are serialized so results cannot overwrite each other", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  let inFlight = 0
  let maxInFlight = 0
  const originalSet = ctx.storage.set
  ctx.storage.set = async (key, value) => {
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
  const ctx = mockContext({ connection: CONNECTION, options: { python: "Z:/not-a-real/python.exe" } })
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

test("setup registers one provider, integration and hook per account", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: {
      python: vibePython(),
      accounts: [{ name: "Mistral Vibe", main: true }, { name: "Mistral Vibe (Work)" }],
    },
  })
  const teardown = await plugin.setup(ctx)
  try {
    // provider.reload() re-invokes the transform (the mock's reload runs the
    // editor again), so adds accumulate per refresh: the DISTINCT provider
    // set is the invariant - one per account plus the derived auto provider.
    const ids = [...new Set(ctx.calls.adds.map((entry) => entry.info.id))].sort()
    assert.deepEqual(ids, ["mistral-vibe", "mistral-vibe-auto", "mistral-vibe-alpha"])
    const names = new Map(ctx.calls.adds.map((entry) => [entry.info.id, entry.info.name]))
    assert.equal(names.get("mistral-vibe"), "Mistral Vibe")
    assert.equal(names.get("mistral-vibe-alpha"), "Mistral Vibe (Work)")
    const hookScopes = ctx.calls.hooks.map((entry) => entry.options.providerID).sort()
    assert.deepEqual(
      hookScopes,
      ["mistral-vibe", "mistral-vibe-auto", "mistral-vibe-alpha"],
      "one sdk hook per account plus the derived auto hook, scoped to their providers",
    )
    assert.equal(ctx.calls.integrationUpdate.id, "mistral-vibe-alpha", "the integration transform covers every account")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("each account's catalog is stored under its own key, never cross-written", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(() => ctx.calls.storageSet.length >= 2, { timeoutMs: 20_000 })
    const keys = ctx.calls.storageSet.map((entry) => entry.key).sort()
    assert.deepEqual(keys, ["catalog:mistral-vibe-a", "catalog:mistral-vibe-b"])
    const statuses = ctx.calls.status.map((entry) => entry.integrationID).sort()
    assert.deepEqual(statuses, ["mistral-vibe-a", "mistral-vibe-b"], "each account gets its own connection status")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the sdk hook routes each provider's models to its own account's executor", async () => {
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const hookA = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-a")
    const hookB = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-b")
    assert.ok(hookA && hookB, "both accounts' hooks are registered")
    const eventA = { package: "@opencode/vibe-agent", sdk: undefined }
    const eventB = { package: "@opencode/vibe-agent", sdk: undefined }
    hookA.hook(eventA)
    hookB.hook(eventB)
    assert.ok(eventA.sdk && eventB.sdk)
    const modelA = eventA.sdk.languageModel("zai-glm-5-3-flash")
    const modelB = eventB.sdk.languageModel("zai-glm-5-3-flash")
    assert.notStrictEqual(modelA.execute, modelB.execute, "each account's model carries its own bridge executor")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the opencode-mistral-vibe:login command launches the setup itself for a named account", async () => {
  const { _setLoginDeps } = await import("../src/accounts.ts")
  let reads = 0
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginBinary: () => "C:/runtime/Scripts/vibe.exe",
    launch: async (binary, env) => {
      launches.push({ binary, env })
    },
    read: async () => (reads++ === 0 ? "OLD-LOGIN" : "NEW-LOGIN"),
  })
  try {
    const ctx = mockContext({
      connection: CONNECTION,
      options: {
        python: vibePython(),
        accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }],
      },
    })
    const teardown = await plugin.setup(ctx)
    try {
      const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:login")
      assert.ok(command, "the guided login command is registered")
      await command.execute({ sessionID: "ses_test", prompt: { text: "Alpha" }, delivery: "steer" })
      assert.ok(ctx.calls.prompts.length >= 1, "the command steers its guidance into the session")
      assert.ok(ctx.calls.prompts[0].text.includes("browser"), "the guidance says the browser is opening")
      assert.ok(!/backed up/.test(ctx.calls.prompts[0].text), "no backup language - nothing is backed up")
      await poll(() => ctx.calls.prompts.length >= 2, { timeoutMs: 10_000 })
      assert.match(ctx.calls.prompts.at(-1).text, /added/, "the completion message lands in the session")
      assert.equal(launches.length, 1, "the plugin launched the setup ITSELF (the Windows #841 fix)")
      const env = launches[0].env
      assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
      assert.equal(
        env.PYTHON_KEYRING_BACKEND,
        "vibe_file_keyring.FileKeyring",
        "the file keyring is selected (bug #841)",
      )
      assert.ok(
        (env.PYTHONPATH ?? "").includes("src"),
        "the keyring backend is importable from the plugin's own src directory",
      )
      assert.ok(
        (env.VIBE_FILE_KEYRING_PATH ?? "").includes("file_keyring.alpha.json"),
        "the login writes DIRECTLY to the Work account's store",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

test("the login command onboards the main account into the original store (no VIBE_FILE_KEYRING_PATH)", async () => {
  const { _setLoginDeps } = await import("../src/accounts.ts")
  let reads = 0
  const launches = []
  _setLoginDeps({
    pollMs: 1,
    timeoutMs: 50,
    loginBinary: () => "C:/runtime/Scripts/vibe.exe",
    launch: async (binary, env) => {
      launches.push({ binary, env })
    },
    read: async () => (reads++ === 0 ? "OLD-LOGIN" : "NEW-LOGIN"),
  })
  try {
    const ctx = mockContext({
      connection: CONNECTION,
      options: { python: vibePython(), accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }] },
    })
    const teardown = await plugin.setup(ctx)
    try {
      const command = ctx.calls.commands.find((definition) => definition.name === "opencode-mistral-vibe:login")
      await command.execute({ sessionID: "ses_test", prompt: { text: "Mistral Vibe" }, delivery: "steer" })
      assert.match(ctx.calls.prompts[0].text, /main account/, "the main account is named")
      await poll(() => ctx.calls.prompts.length >= 2, { timeoutMs: 10_000 })
      assert.match(ctx.calls.prompts.at(-1).text, /logged in/, "the main account completes")
      assert.equal(launches.length, 1)
      assert.equal(launches[0].env.VIBE_FILE_KEYRING_PATH, undefined, "the main account logs into the ORIGINAL store")
      assert.equal(
        launches[0].env.PYTHON_KEYRING_BACKEND,
        "vibe_file_keyring.FileKeyring",
        "the #841 fix applies to the main account too",
      )
    } finally {
      await teardown()
      delete process.env.FAKE_BRIDGE_SCENARIO
    }
  } finally {
    _setLoginDeps(undefined)
  }
})

// --- the derived auto provider (plan-auto-provider.md T5) ---

test("the two-account config registers the derived auto provider with the deduped authenticated union", async () => {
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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
    const autoAdds = ctx.calls.adds.filter((entry) => entry.info.id === "mistral-vibe-auto")
    assert.ok(autoAdds.length >= 2, "the auto provider must be registered and re-registered on every reload")
    assert.equal(autoAdds[0].info.name, "Mistral Vibe Auto")
    assert.equal(autoAdds[0].info.package, "aisdk:@opencode/vibe-agent")
    // Config order A then B, first-wins dedupe by model id, authenticated
    // entries only: shared-model comes from A, only-a-model joins from A, B's
    // duplicate copy and the unauthenticated model do not.
    assert.deepEqual(
      autoAdds[0].models.map((model) => model.id),
      ["shared-model", "only-a-model"],
    )
    // The union recomputes on every reload - no separate storage: after the
    // probe refresh the saved-only model is gone and the probe catalog is in.
    const refreshed = autoAdds.at(-1)
    assert.ok(
      refreshed.models.some((model) => model.id === "fake-model"),
      "the probe catalog feeds the union",
    )
    assert.ok(!refreshed.models.some((model) => model.id === "only-a-model"), "no stale union survives a reload")
    const shared = refreshed.models.find((model) => model.id === "zai-glm-5-3-flash")
    assert.equal(shared.cost[0].input, 0.15, "the union's models carry the shared per-model mapping")
    const autoHook = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-auto")
    assert.ok(autoHook, "a third sdk hook is registered scoped to mistral-vibe-auto")
    assert.equal(autoHook.kind, "sdk")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the single-account config registers no auto provider and no auto hook", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    assert.ok(
      !ctx.calls.adds.some((entry) => entry.info.id === "mistral-vibe-auto"),
      "no auto provider without 2+ accounts",
    )
    assert.ok(
      !ctx.calls.hooks.some((entry) => entry.options.providerID === "mistral-vibe-auto"),
      "no auto hook without 2+ accounts",
    )
    assert.equal(ctx.calls.hooks.length, 1, "only the account's own sdk hook")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the auto provider serves each request through the budget-winning account's bridge environment", async () => {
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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
    const autoHook = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-auto")
    assert.ok(autoHook, "the auto sdk hook must be registered")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    autoHook.hook(event)
    assert.ok(event.sdk, "the auto hook must install an sdk")
    const model = event.sdk.languageModel("zai-glm-5-3-flash")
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

test("a budget fetch answered without a budget event records the real cause", async () => {
  process.env.FAKE_BRIDGE_SCENARIO = "stream"
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    await poll(
      () => autoState("mistral-vibe-a").budget !== undefined && autoState("mistral-vibe-b").budget !== undefined,
      { timeoutMs: 20_000, intervalMs: 25, label: "the setup-time budget fetch" },
    )
    recordBudget("mistral-vibe-a", { remaining: 1 }, Date.now())
    recordBudget("mistral-vibe-b", { remaining: 999 }, Date.now())
    const autoHook = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-auto")
    assert.ok(autoHook, "the auto sdk hook must be registered")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    autoHook.hook(event)
    const model = event.sdk.languageModel("mistral-large-3")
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const autoHook = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-auto")
    assert.ok(autoHook, "the auto sdk hook must be registered")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    autoHook.hook(event)
    const model = event.sdk.languageModel("kimi-k2")
    const reloadsBefore = ctx.calls.reloads
    await assert.rejects(
      model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      (error) =>
        error.message ===
        'No configured Mistral Vibe account offers model "kimi-k2" (mistral-vibe-auto). ' +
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
  })
  const teardown = await plugin.setup(ctx)
  try {
    const autoHook = ctx.calls.hooks.find((entry) => entry.options.providerID === "mistral-vibe-auto")
    assert.ok(autoHook, "the auto sdk hook must be registered")
    const event = { package: "@opencode/vibe-agent", sdk: undefined }
    autoHook.hook(event)
    const model = event.sdk.languageModel("fake-model")
    await assert.rejects(
      model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      (error) =>
        error.message ===
        'No configured Mistral Vibe account offers model "fake-model" (mistral-vibe-auto). ' +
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
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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

test("the report command registers beside version/login with the D1 name and description", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    const names = ctx.calls.commands.map((definition) => definition.name)
    assert.deepEqual(names, [
      "opencode-mistral-vibe:version",
      "opencode-mistral-vibe:login",
      "opencode-mistral-vibe:report",
      "opencode-mistral-vibe:help",
      "opencode-mistral-vibe:status",
      "opencode-mistral-vibe:models",
      "opencode-mistral-vibe:refresh",
      "opencode-mistral-vibe:doctor",
      "opencode-mistral-vibe:accounts",
      "opencode-mistral-vibe:config",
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
  const ctx = mockContext({ saved, connection: CONNECTION })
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

test("the help command registers beside version/login/report with the plan name and description", async () => {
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
    assert.equal(registered.length, 10, "ten commands are registered")
    assert.equal(COMMAND_SUMMARY.length, 10, "COMMAND_SUMMARY lists exactly ten entries")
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

const STATUS_DESCRIPTION = "Show per-account connection, budget, cooldowns, catalog sources and the runtime line"
const MODELS_DESCRIPTION = "List each account's models with costs and authenticated state"
const REFRESH_DESCRIPTION = "Refresh every account's catalog and budget now, then summarize"
const DOCTOR_DESCRIPTION = "Run the subsystem health checks and report each with its real cause"
const STATUS_FOOTER =
  "The derived auto provider (mistral-vibe-auto, present with 2+ accounts) reads exactly these inputs - connection, authenticated models, budget, 429 cooldowns - to pick the account that serves each request."
const MODELS_FOOTER =
  "/opencode-mistral-vibe:refresh fetches fresh catalogs; the derived auto provider's union (mistral-vibe-auto, 2+ accounts) spans exactly these per-account lists, authenticated entries only."
const SKIP_REASON =
  "Budget refresh: skipped - no auto provider is configured (2+ accounts derive it; budgets are only fetched for its account ranking)."
const RAN_LINE = "Budget refresh: ran (the same fetch the 5-minute auto cadence uses)."

const command = (ctx, name) => {
  const definition = ctx.calls.commands.find((entry) => entry.name === name)
  assert.ok(definition, `the ${name} command must be registered under its full plugin-prefixed name`)
  return definition
}

test("the four visibility commands register beside the existing suite, bare-args in COMMAND_SUMMARY", async () => {
  const { COMMAND_SUMMARY } = await import("../src/help.ts")
  const ctx = mockContext({})
  const teardown = await plugin.setup(ctx)
  try {
    const descriptions = new Map(ctx.calls.commands.map((definition) => [definition.name, definition.description]))
    for (const [name, description] of [
      ["opencode-mistral-vibe:status", STATUS_DESCRIPTION],
      ["opencode-mistral-vibe:models", MODELS_DESCRIPTION],
      ["opencode-mistral-vibe:refresh", REFRESH_DESCRIPTION],
      ["opencode-mistral-vibe:doctor", DOCTOR_DESCRIPTION],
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

test("the status command steers exactly ONE message from the seeded in-memory state", async () => {
  const { _setStatusDeps } = await import("../src/status.ts")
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
  // the wiring leaves on their production defaults.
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
  })
  const ctx = mockContext({ saved })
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
        "opencode-mistral-vibe status: the snapshot below is the plugin's in-memory state - nothing was probed or fetched to build it.",
      ),
    )
    assert.ok(
      steered.text.includes('Account "Mistral Vibe" (mistral-vibe, main): connected'),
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
      steered.text.includes(", pinned mistral-vibe 3.1.3, managed runtime: "),
      "the runtime line renders the pinned version",
    )
    assert.ok(steered.text.endsWith(STATUS_FOOTER), "the auto-provider footer closes the message")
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
  const ctx = mockContext({ saved })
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

test("the refresh command without an auto provider steers the skip-reason summary once", async () => {
  const ctx = mockContext({ connection: CONNECTION })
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
    assert.ok(steered.text.includes(SKIP_REASON), "the skip states its reason")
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
  const { _setBudgetFetcher, BUDGET_TTL_MS } = await import("../src/auto.ts")
  const ctx = mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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
  const { _setBudgetFetcher, BUDGET_TTL_MS } = await import("../src/auto.ts")
  const ctx = mockContext({
    options: { python: vibePython(), accounts: [{ name: "A", main: true }, { name: "B" }] },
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

test("the doctor command steers exactly ONE message from the seeded probes", async () => {
  const { _setDoctorDeps } = await import("../src/doctor.ts")
  const { LOG_POINTERS } = await import("../src/report.ts")
  const catalog = {
    type: "catalog",
    version: "3.1.3",
    source: "remote",
    models: [
      { id: "model-a", name: "A", context: 5, output: 5, images: false, efforts: [], authenticated: true },
      { id: "model-b", name: "B", context: 5, output: 5, images: false, efforts: [], authenticated: false },
    ],
  }
  _setDoctorDeps({
    probeVersion: async () => "3.1.3",
    store: async () => ({ state: "exists-readable" }),
    backend: async () => ({ ok: true }),
    bridge: async () => ({ catalog }),
    log: async () => ({ exists: true, size: 1234 }),
  })
  const ctx = mockContext({})
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:doctor").execute({
      sessionID: "ses_test",
      prompt: { text: "" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(
      steered.text.startsWith("opencode-mistral-vibe doctor: five subsystem probes below"),
      "the doctor header opens the message",
    )
    assert.ok(
      steered.text.includes(`Interpreter: ${vibePython()}`),
      "the wiring's resolvePython feeds the runtime probe",
    )
    assert.ok(
      steered.text.includes("mistral-vibe version: 3.1.3 (compatible with the pinned 3.1.x gate)"),
      "the seamed version probe feeds the gate verdict",
    )
    assert.ok(
      steered.text.includes(
        `Mistral Vibe (mistral-vibe, main): store ${join(homedir(), ".vibe", "file_keyring.json")} exists-readable`,
      ),
      "the wiring's accounts feed the store sections",
    )
    assert.ok(
      steered.text.includes(`vibe_file_keyring under ${vibePython()}: loadable`),
      "the seamed backend probe feeds the backend section",
    )
    assert.ok(
      steered.text.includes("Mistral Vibe (mistral-vibe): probe ok: catalog remote, 1/2 models authenticated"),
      "the seamed bridge probe feeds the bridge section",
    )
    assert.ok(
      steered.text.includes(
        `${LOG_POINTERS.path}: present, 1234 bytes (cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)`,
      ),
      "the seamed log stat renders",
    )
  } finally {
    await teardown()
    _setDoctorDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// --- the config-ux commands (plan-config-ux-02-execution.md T2, citing D1/D3/D4) ---
// Both commands steer exactly ONE message; the plugin NEVER writes a config
// file and NEVER deletes a credential store - every case below runs fully
// offline through the _setConfigUxDeps seam and the mockContext seam.

const ACCOUNTS_DESCRIPTION = "Add, remove or rename a Vibe account (agent-steered config edit)"
const CONFIG_DESCRIPTION = "Open the active opencode config file with the OS default app"

// The pinned D3 reload/restart wording (byte-exact, never rewrapped).
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

const STORE_ALPHA = join(homedir(), ".vibe", "file_keyring.alpha.json")
const STORE_STUDIO = join(homedir(), ".vibe", "file_keyring.studio.json")

const accountsContext = () =>
  mockContext({
    connection: CONNECTION,
    options: { python: vibePython(), accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }] },
  })

test("the accounts and config commands register beside the eight with the D1 descriptions", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    assert.equal(command(ctx, "opencode-mistral-vibe:accounts").description, ACCOUNTS_DESCRIPTION)
    assert.equal(command(ctx, "opencode-mistral-vibe:config").description, CONFIG_DESCRIPTION)
    assert.equal(ctx.calls.commands.length, 10, "ten commands are registered in total")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: a bare run steers ONE usage message listing all three verbs and the configured accounts", async () => {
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
        "Usage: /opencode-mistral-vibe:accounts add <name> | remove <name> [--delete-credentials] | rename <old> <new>.",
      ),
      "the usage lists all three verbs with the D1 arg shape",
    )
    assert.ok(steered.text.includes("Configured accounts: Mistral Vibe, Work."), "the configured accounts are listed")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: add with a new name steers ONE add instruction with the reload wording and the login chain", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "add Studio" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(steered.text.includes('{ "name": "Studio" }'), "the exact JSON fragment for the surgical edit")
    assert.ok(steered.text.includes("surgically"), "the edit is surgical and comment-preserving")
    assert.ok(steered.text.includes(RELOAD_RESTART), "the pinned D3 reload/restart wording appears verbatim")
    assert.ok(steered.text.includes("/opencode-mistral-vibe:login Studio"), "the login chain follows the reload")
    assert.ok(!steered.text.includes("is already configured"), "a new name is not the idempotent path")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: add with an already-configured name steers the no-edit login pointer (D3 idempotent)", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "add work" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes("already configured"), "the idempotent path is recognized")
    assert.ok(
      steered.text.includes("/opencode-mistral-vibe:login Work"),
      "the steer points at the guided login for the configured name",
    )
    assert.ok(!steered.text.includes('{ "name"'), "the no-edit path carries no edit instruction")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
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
    assert.ok(steered.text.includes("mistral-vibe-auto"), "the real cause names the reserved provider id")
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
    assert.ok(steered.text.includes("Configured accounts: Mistral Vibe, Work."), "the configured accounts are listed")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: remove with a found name steers the keep-by-default removal instruction", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "remove Work" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes('{ "name": "Alpha" }'), "the exact fragment to remove")
    assert.ok(steered.text.includes(STORE_ALPHA), "the kept credential store path is named")
    assert.ok(steered.text.includes("KEPT"), "the store is kept by default")
    assert.ok(!/delete the file/i.test(steered.text), "no deletion instruction without the flag")
    assert.ok(steered.text.includes("catalog:mistral-vibe-alpha"), "the stored catalog keys are documented")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: remove with --delete-credentials steers the agent-side deletion instruction", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "remove Work --delete-credentials" },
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
  }
})

test("the accounts command: rename steers the named-account instruction with both store paths and both provider ids", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "rename Work Studio" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(
      steered.text.includes('{ "name": "Alpha" }') && steered.text.includes('{ "name": "Studio" }'),
      "the config edit renames the entry",
    )
    assert.ok(
      steered.text.includes(STORE_ALPHA) && steered.text.includes(STORE_STUDIO),
      "both exact store paths are named",
    )
    assert.ok(steered.text.includes("mistral-vibe-alpha becomes mistral-vibe-studio"), "both provider ids are named")
    assert.ok(steered.text.includes(RELOAD_RESTART), "the pinned D3 reload/restart wording appears verbatim")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the accounts command: rename to an invalid new name steers the real cause", async () => {
  const ctx = accountsContext()
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:accounts").execute({
      sessionID: "ses_test",
      prompt: { text: "rename Work auto" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.startsWith("The account cannot be renamed: "), "the failure names itself")
    assert.ok(steered.text.includes("mistral-vibe-auto"), "the real cause names the reserved provider id")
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

test("the config command: a bare or unknown run steers ONE usage message naming the open arg", async () => {
  const ctx = mockContext({ connection: CONNECTION })
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:config").execute({
      sessionID: "ses_test",
      prompt: { text: "frobnicate" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.equal(steered.sessionID, "ses_test")
    assert.equal(steered.delivery, "steer")
    assert.ok(steered.text.startsWith("Usage: /opencode-mistral-vibe:config open"), "the usage names the open arg")
  } finally {
    await teardown()
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the config command: open discovers the active config and steers the opened path with the OPENCODE_CONFIG caveat", async () => {
  const { _setConfigUxDeps } = await import("../src/configux.ts")
  const projectDirectory = join(tmpdir(), "opencode-mock-project")
  const found = join(projectDirectory, "opencode.json")
  const spawned = []
  _setConfigUxDeps({
    exists: (path) => path === found,
    platform: () => "linux",
    spawn: (cmd, args, options) => {
      spawned.push({ cmd, args, options })
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit("close"))
      return child
    },
  })
  const ctx = mockContext({ connection: CONNECTION, projectDirectory })
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:config").execute({
      sessionID: "ses_test",
      prompt: { text: "open" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes(found), "the exact discovered path is steered")
    assert.ok(steered.text.includes("OPENCODE_CONFIG"), "the caveat is stated")
    assert.ok(steered.text.includes("default app"), "the opener is the OS default app")
    assert.equal(spawned.length, 1, "the opener spawned once")
    assert.equal(spawned[0].cmd, "xdg-open", "the injected platform picks the linux opener")
  } finally {
    await teardown()
    _setConfigUxDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the config command: open with no config file found steers the honest not-found", async () => {
  const { _setConfigUxDeps } = await import("../src/configux.ts")
  _setConfigUxDeps({ exists: () => false })
  const ctx = mockContext({ connection: CONNECTION, projectDirectory: join(tmpdir(), "opencode-mock-none") })
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:config").execute({
      sessionID: "ses_test",
      prompt: { text: "open" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes("Could not find an OpenCode config file"), "the honest not-found")
    assert.ok(steered.text.includes("OPENCODE_CONFIG"), "the override hint survives")
  } finally {
    await teardown()
    _setConfigUxDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the config command: an opener spawn failure steers the found path and the real cause", async () => {
  const { _setConfigUxDeps } = await import("../src/configux.ts")
  const projectDirectory = join(tmpdir(), "opencode-mock-fail")
  const found = join(projectDirectory, "opencode.json")
  _setConfigUxDeps({
    exists: (path) => path === found,
    platform: () => "linux",
    spawn: () => {
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" })))
      return child
    },
  })
  const ctx = mockContext({ connection: CONNECTION, projectDirectory })
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:config").execute({
      sessionID: "ses_test",
      prompt: { text: "open" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer message per invocation")
    const steered = ctx.calls.prompts[0]
    assert.ok(steered.text.includes(found), "the found path is steered")
    assert.ok(steered.text.includes("could not open it with the OS default app"), "the launch failure names itself")
    assert.ok(steered.text.includes("spawn xdg-open ENOENT"), "the real cause")
    assert.ok(steered.text.includes("OPENCODE_CONFIG"), "the caveat survives the failure too")
  } finally {
    await teardown()
    _setConfigUxDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("the config command: a discovery probe error steers the real cause exactly once", async () => {
  const { _setConfigUxDeps } = await import("../src/configux.ts")
  _setConfigUxDeps({
    exists: () => {
      throw Object.assign(new Error("EACCES: probe refused"), { code: "EACCES" })
    },
  })
  const ctx = mockContext({ connection: CONNECTION, projectDirectory: join(tmpdir(), "opencode-mock-error") })
  const teardown = await plugin.setup(ctx)
  try {
    await command(ctx, "opencode-mistral-vibe:config").execute({
      sessionID: "ses_test",
      prompt: { text: "open" },
      delivery: "steer",
    })
    assert.equal(ctx.calls.prompts.length, 1, "exactly ONE steer even when the discovery fails")
    assert.ok(
      ctx.calls.prompts[0].text.startsWith("The config-open instruction could not be assembled: "),
      "the failure names itself",
    )
    assert.ok(ctx.calls.prompts[0].text.includes("EACCES: probe refused"), "the real cause")
  } finally {
    await teardown()
    _setConfigUxDeps(undefined)
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})
