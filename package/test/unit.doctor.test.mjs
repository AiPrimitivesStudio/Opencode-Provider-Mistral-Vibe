import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { vibePython } from "./helpers.mjs"

// The health probes (plan-visibility-commands.md T2, merged into the status
// command): the seam-injected tests never spawn anything and never touch real
// state; the probe-IMPLEMENTATION tests use hermetic tmpdir fixtures, the test
// interpreter (vibePython) and the scripted fake bridge - all offline. The
// probes are exported from src/status.ts (the doctor command folded into
// status); the message assertions run through buildStatusMessage.
const { collectStatus, buildStatusMessage, probeStore, probeBackend, probeBridge, probeLog, _setStatusDeps } =
  await import("../src/status.ts")
const { LOG_POINTERS } = await import("../src/report.ts")
const { REQUIRED_VIBE_VERSION, _setProbedVersion } = await import("@aiprimitivesstudio/mistral-vibe-runtime/runtime")

// The gate line is DERIVED from the pin (never a second stale hardcode): the
// tests assert whatever the pinned runtime says, so a pin move cannot leave
// the display strings behind again.
const PIN = REQUIRED_VIBE_VERSION
const GATE = `${PIN.split(".").slice(0, 2).join(".")}.x`
const MANAGED = `C:/managed/${PIN}/Scripts/python.exe`
const TEST_PYTHON = "C:/runtime/Scripts/python.exe"

const HEADER =
  "opencode-mistral-vibe status: the command first runs the same budget refresh and usage-snapshot publish the refresh command runs (a zero-completion plan read, never a completion), then renders the snapshot sections from the plugin's in-memory state; the health sections run the zero-spend probes."

// The real probeVersion default resolves through runtime.ts's cache, seeded
// here (the existing _setProbedVersion seam path) so no test spawns a probe.
_setProbedVersion(TEST_PYTHON, PIN)

const catalogRaw = (source, models) => ({
  type: "catalog",
  version: "3.1.3",
  ...(source === undefined ? {} : { source }),
  models: models.map(([id, authenticated]) => ({
    id,
    name: id,
    context: 5,
    output: 5,
    images: false,
    efforts: [],
    authenticated,
  })),
})

const THREE = [
  ["zai-glm-5-3-flash", true],
  ["mistral-large-4-0", false],
  ["zai-glm-5-3", true],
]

// ALL-NAMED fixtures: every account carries its own namespace and its own
// credential store; there is no main flag anywhere. The id mirrors the
// runtime's accountId rule (an already-prefixed slug is not double-prefixed).
const namedAccount = (name, slug) => ({
  name,
  id: slug.startsWith("mistral-vibe") ? slug : `mistral-vibe-${slug}`,
  namespace: slug,
  credentials: `C:/vibe/file_keyring.${slug}.json`,
})

const deps = (overrides = {}) => ({
  accounts: async () => [namedAccount("Mistral Vibe", "mistral-vibe"), namedAccount("Alpha", "alpha")],
  catalog: async () => catalogRaw("cache", THREE),
  connection: async () => ({ id: "cred_test" }),
  autoState: () => ({
    budget: undefined,
    budgetError: undefined,
    budgetFailures: 0,
    cooldownUntil: 0,
    rateLimitCount: 0,
    rateLimitWindowStart: 0,
  }),
  python: async () => TEST_PYTHON,
  managed: () => MANAGED,
  store: async () => ({ state: "exists-readable" }),
  backend: async () => ({ ok: true }),
  bridge: async () => ({ catalog: catalogRaw("cache", THREE) }),
  log: async () => ({ exists: true, size: 1234 }),
  ...overrides,
})

// (1) runtime probe success and failure
test("the runtime probe: the resolved interpreter, the seeded version probe and the managed state", async () => {
  const data = await collectStatus(deps())
  assert.deepEqual(data.runtime.python, { ok: true, value: TEST_PYTHON })
  assert.deepEqual(data.version, { ok: true, value: PIN }, "the version probe runs against the resolved interpreter")
  assert.deepEqual(data.runtime.managed, { ok: true, value: MANAGED })
  const message = buildStatusMessage(data)
  assert.ok(message.startsWith(HEADER), `the header opens the message, got:\n${message}`)
  assert.ok(message.includes("Runtime:"))
  assert.ok(message.includes(`interpreter ${TEST_PYTHON}`))
  assert.ok(message.includes(`mistral-vibe version: ${PIN} (compatible with the pinned ${GATE} gate)`))
  assert.ok(message.includes(`managed runtime: present (${MANAGED})`))
})

test("the runtime probe failure: the real resolution error renders inline and the version and backend probes name the skip reason", async () => {
  const cause = `Mistral Vibe's Python environment was not found. Install with uv tool install mistral-vibe==${PIN}, or set the 'python' option in your opencode.json plugin options.`
  const message = buildStatusMessage(
    await collectStatus(
      deps({
        python: async () => {
          throw new Error(cause)
        },
        managed: () => undefined,
      }),
    ),
  )
  assert.ok(message.includes(`interpreter unknown (real cause: ${cause})`))
  assert.ok(
    message.includes(
      `mistral-vibe version: unknown (real cause: not probed (the interpreter could not be resolved: ${cause}))`,
    ),
  )
  assert.ok(message.includes("managed runtime: absent"))
  assert.ok(
    message.includes(
      `vibe_file_keyring: unknown (real cause: not probed (the interpreter could not be resolved: ${cause}))`,
    ),
    "the backend probe is skipped with the real skip reason",
  )
})

// (2) the version-gate verdict
test(`the version-gate verdict: ${GATE} compatible, a foreign version INCOMPATIBLE, not installed honest, probe failure with its cause`, async () => {
  const incompatible = buildStatusMessage(await collectStatus(deps({ probeVersion: async () => "3.0.9" })))
  assert.ok(
    incompatible.includes(
      `mistral-vibe version: 3.0.9 (INCOMPATIBLE: the pinned gate accepts the ${GATE} line only, pinned ${REQUIRED_VIBE_VERSION})`,
    ),
  )
  const none = buildStatusMessage(await collectStatus(deps({ probeVersion: async () => undefined })))
  assert.ok(none.includes(`mistral-vibe version: not installed (the pinned runtime is ${REQUIRED_VIBE_VERSION})`))
  const probeFail = buildStatusMessage(
    await collectStatus(
      deps({
        probeVersion: async () => {
          throw new Error("probe exploded")
        },
      }),
    ),
  )
  assert.ok(probeFail.includes("mistral-vibe version: unknown (real cause: probe exploded)"))
})

// (3) the store probe implementation: existence and JSON readability only
test("probeStore: exists-readable, exists-unparseable with a REDACTED cause, and missing - content never leaks", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-doctor-"))
  try {
    const good = join(root, "good.json")
    writeFileSync(good, JSON.stringify({ tokens: ["secret-token-not-shown"] }))
    assert.deepEqual(await probeStore(good), { state: "exists-readable" })
    const bad = join(root, "bad.json")
    writeFileSync(bad, "SECRET-TOKEN-123")
    const unparseable = await probeStore(bad)
    assert.equal(unparseable.state, "exists-unparseable")
    assert.ok(
      unparseable.cause.includes("<store content redacted>"),
      `the cause must be redacted: ${unparseable.cause}`,
    )
    assert.ok(!unparseable.cause.includes("SECRET-TOKEN-123"), "store content must never leak into the cause")
    assert.deepEqual(await probeStore(join(root, "absent.json")), { state: "missing" })
    const unreadable = await probeStore(root)
    assert.equal(unreadable.state, "unreadable", "a read failure that is not ENOENT is unreadable, not missing")
    assert.ok(unreadable.cause.length > 0, "the real read failure rides along")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("the per-account store sections: every account probes its OWN credential file; every state renders", async () => {
  const called = []
  const message = buildStatusMessage(
    await collectStatus(
      deps({
        store: async (path) => {
          called.push(path)
          return { state: "exists-readable" }
        },
      }),
    ),
  )
  assert.deepEqual(
    called,
    ["C:/vibe/file_keyring.mistral-vibe.json", "C:/vibe/file_keyring.alpha.json"],
    "every account's store probe reads that account's own credentials path - no fallback, no original store",
  )
  assert.ok(
    message.includes("Mistral Vibe (mistral-vibe): store C:/vibe/file_keyring.mistral-vibe.json exists-readable"),
  )
  assert.ok(message.includes("Alpha (mistral-vibe-alpha): store C:/vibe/file_keyring.alpha.json exists-readable"))
  assert.ok(!message.includes(", main"), "no store section renders a ', main' label - every account renders uniformly")
  const mixed = buildStatusMessage(
    await collectStatus(
      deps({
        store: async (path) =>
          path.endsWith(".alpha.json")
            ? { state: "missing" }
            : {
                state: "exists-unparseable",
                cause: "Unexpected token 'S', \"<store content redacted>\" is not valid JSON",
              },
      }),
    ),
  )
  assert.ok(
    mixed.includes(
      `store C:/vibe/file_keyring.mistral-vibe.json exists-unparseable (real cause: Unexpected token 'S', "<store content redacted>" is not valid JSON)`,
    ),
  )
  assert.ok(mixed.includes("store C:/vibe/file_keyring.alpha.json missing"))
  const unreadable = buildStatusMessage(
    await collectStatus(
      deps({
        store: async () => ({ state: "unreadable", cause: "EACCES: permission denied" }),
        backend: async () => ({ ok: false, cause: "Traceback: ModuleNotFoundError" }),
      }),
    ),
  )
  assert.ok(unreadable.includes("unreadable (real cause: EACCES: permission denied)"))
  assert.ok(
    unreadable.includes(`vibe_file_keyring under ${TEST_PYTHON}: failed (real cause: Traceback: ModuleNotFoundError)`),
    "a failed backend import renders with its real stderr",
  )
})

// (4) the keyring-backend probe (real implementation, offline). The probe
// spawns under environment(account) - the account is REQUIRED (all-named: no
// account, no bridge environment), any account's env proves the trio rode along.
const PROBE_ACCOUNT = {
  name: "Probe",
  id: "mistral-vibe-probe",
  namespace: "probe",
  credentials: "C:/vibe/file_keyring.probe.json",
}
test("probeBackend: the backend imports under the test interpreter (its success proves the environment trio rode along)", async () => {
  const ok = await probeBackend(vibePython(), PROBE_ACCOUNT)
  assert.deepEqual(ok, { ok: true })
})

test("probeBackend: a failing probe carries the real stderr, never a mask", async () => {
  const failed = await probeBackend(process.execPath, PROBE_ACCOUNT)
  assert.equal(failed.ok, false)
  assert.ok(failed.cause.length > 0, `the real stderr must ride along, got: ${JSON.stringify(failed)}`)
})

// (5) the bridge probe
test("the bridge probe sits behind the seam: source, authenticated count, the no-catalog case and the failure cause", async () => {
  const message = buildStatusMessage(await collectStatus(deps()))
  assert.ok(message.includes("Mistral Vibe (mistral-vibe): probe ok: catalog cache, 2/3 models authenticated"))
  assert.ok(message.includes("Alpha (mistral-vibe-alpha): probe ok: catalog cache, 2/3 models authenticated"))
  const noCatalog = buildStatusMessage(await collectStatus(deps({ bridge: async () => ({ catalog: undefined }) })))
  assert.ok(noCatalog.includes("Mistral Vibe (mistral-vibe): probe failed: the probe completed but emitted no catalog"))
  const boom = buildStatusMessage(
    await collectStatus(
      deps({
        bridge: async () => {
          throw new Error("bridge exploded")
        },
      }),
    ),
  )
  assert.ok(boom.includes("Mistral Vibe (mistral-vibe): probe failed: bridge exploded"))
})

test("the real bridge probe returns the fake bridge's catalog source and authenticated count (offline fixture)", async () => {
  const { configure } = await import("@aiprimitivesstudio/mistral-vibe-runtime/process")
  const { resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")
  configure({
    bridge: fileURLToPath(new URL("./fixtures/fake-bridge.py", import.meta.url)),
    config: resolveConfig({ python: vibePython() }),
  })
  delete process.env.FAKE_BRIDGE_SCENARIO
  try {
    const probe = await probeBridge({
      name: "Mistral Vibe",
      id: "mistral-vibe",
      namespace: "mistral-vibe",
      credentials: "C:/vibe/file_keyring.mistral-vibe.json",
    })
    assert.equal(probe.catalog?.source, "remote")
    assert.equal(probe.catalog?.models.length, 5)
    assert.equal(probe.catalog?.models.filter((model) => model.authenticated).length, 5)
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

test("a failing real bridge probe renders its real cause through the collect path", async () => {
  const { configure } = await import("@aiprimitivesstudio/mistral-vibe-runtime/process")
  const { resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")
  configure({
    bridge: fileURLToPath(new URL("./fixtures/fake-bridge.py", import.meta.url)),
    config: resolveConfig({ python: "Z:/not-a-real/python.exe" }),
  })
  try {
    const message = buildStatusMessage(
      await collectStatus(
        deps({
          python: async () => "Z:/not-a-real/python.exe",
          backend: async () => ({ ok: true }),
          bridge: probeBridge,
        }),
      ),
    )
    assert.ok(message.includes("probe failed: Cannot start the Mistral Vibe Python environment"))
  } finally {
    delete process.env.FAKE_BRIDGE_SCENARIO
  }
})

// (6) the diagnostics log stat
test("probeLog and its section: stat only, with the LOG_POINTERS cap and rotations named", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-doctor-"))
  try {
    const log = join(root, "errors.log")
    writeFileSync(log, "x".repeat(1234))
    assert.deepEqual(await probeLog(log), { exists: true, size: 1234 })
    assert.deepEqual(await probeLog(join(root, "absent.log")), { exists: false })
    if (process.platform !== "win32") {
      // POSIX only: a file used as a directory component fails with ENOTDIR,
      // exercising the non-ENOENT branch (Windows maps every stat failure to ENOENT).
      const notDir = await probeLog(join(log, "deeper"))
      assert.equal(notDir.exists, false, "a stat failure that is not ENOENT still reports absent")
      assert.ok(notDir.cause.length > 0, "the real stat failure rides along")
    }
    const message = buildStatusMessage(await collectStatus(deps()))
    assert.ok(message.includes("Diagnostics log (stat only - the content is never read):"))
    assert.ok(
      message.includes(
        `${LOG_POINTERS.path}: present, 1234 bytes (cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)`,
      ),
    )
    const absentMessage = buildStatusMessage(await collectStatus(deps({ log: async () => ({ exists: false }) })))
    assert.ok(
      absentMessage.includes(
        `${LOG_POINTERS.path}: absent (no diagnostics written yet; cap 100000 bytes, rotations .1/.2/.3 with the oldest dropped)`,
      ),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// (7) the assembled message structure
test("the five probes assemble into ONE message in the fixed probe order", async () => {
  const message = buildStatusMessage(await collectStatus(deps()))
  const order = [
    HEADER,
    "Accounts:",
    "Catalog sources:",
    "Runtime:",
    "Version gate:",
    "Credential stores",
    "Keyring backend",
    "Bridge probes",
    "Diagnostics log",
  ]
  let position = -1
  for (const needle of order) {
    const next = message.indexOf(needle, position + 1)
    assert.ok(next > position, `"${needle}" must follow the previous section`)
    position = next
  }
})

test("an accounts-read failure renders the store and bridge sections unavailable with the real cause", async () => {
  const message = buildStatusMessage(
    await collectStatus(
      deps({
        accounts: async () => {
          throw new Error("accounts exploded")
        },
      }),
    ),
  )
  assert.ok(
    message.includes(
      "Credential stores (existence and JSON readability only - the content is never read or shown):\nunavailable (real cause: accounts exploded)",
    ),
  )
  assert.ok(
    message.includes(
      "Bridge probes (one zero-spend probe request per account - never a completion):\nunavailable (real cause: accounts exploded)",
    ),
  )
  assert.ok(
    message.includes(
      "vibe_file_keyring: unknown (real cause: not probed (the accounts read failed: accounts exploded))",
    ),
    "the backend probe needs an account's bridge environment - a failed accounts read names its real cause",
  )
  assert.ok(message.startsWith(HEADER), "the message is still assembled around the failure")
})

test("never-mask: failures in the injected probes render inline with the message still assembled", async () => {
  const message = buildStatusMessage(
    await collectStatus(
      deps({
        managed: () => {
          throw new Error("managed exploded")
        },
        store: async () => {
          throw new Error("store stat exploded")
        },
        backend: async () => {
          throw new Error("backend exploded")
        },
        log: async () => {
          throw new Error("log stat exploded")
        },
      }),
    ),
  )
  for (const cause of ["managed exploded", "store stat exploded", "backend exploded", "log stat exploded"]) {
    assert.ok(message.includes(cause), `the real cause "${cause}" must render inline`)
  }
  assert.ok(message.includes("managed runtime: unknown (real cause: managed exploded)"))
  assert.ok(message.includes("vibe_file_keyring: unknown (real cause: backend exploded)"))
  assert.ok(message.includes("store stat exploded"))
  assert.ok(message.includes("log stat exploded"))
})

// (8) the seam restore
test("_setStatusDeps(undefined) restores the production defaults", async () => {
  _setStatusDeps({ python: async () => "C:/seam/python.exe", managed: () => "C:/seam/managed.exe" })
  const seeded = await collectStatus({})
  assert.deepEqual(seeded.runtime.python, { ok: true, value: "C:/seam/python.exe" })
  assert.deepEqual(seeded.runtime.managed, { ok: true, value: "C:/seam/managed.exe" })
  _setStatusDeps(undefined)
  const production = await collectStatus({})
  assert.equal(
    production.runtime.python.ok,
    false,
    "without the wiring the interpreter reader's real cause renders inline",
  )
  assert.ok(production.runtime.python.cause.includes("supplied by the command wiring"))
  assert.equal(
    production.runtime.managed.ok,
    false,
    "without the wiring the managed reader's real cause renders inline",
  )
  assert.equal(production.stores.ok, false, "the store sections need the wiring's accounts")
  assert.equal(production.bridges.ok, false, "the bridge sections need the wiring's accounts")
  assert.equal(production.backend.ok, false, "the backend probe is skipped when the interpreter cannot be resolved")
  assert.match(production.backend.cause, /not probed/)
  assert.equal(production.log.ok, true, "the log probe default is the real stat of LOG_POINTERS.path")
})
