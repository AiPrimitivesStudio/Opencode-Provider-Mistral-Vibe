import assert from "node:assert/strict"
import { test, beforeEach, afterEach } from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { APICallError } from "@ai-sdk/provider"

// run() spawns the bridge resolved by python()/configure. Point both at the
// scripted fake bridge so the whole spawn/parse/kill machinery is exercised.
process.env.FAKE_BRIDGE_WARM_PID_FILE = join(tmpdir(), `fake-bridge-warm-${process.pid}.pid`)

const { vibePython } = await import("./helpers.mjs")
const { resolveConfig } = await import("../src/config.ts")
const { autoState, resetAutoState } = await import("../src/auto.ts")

const { run, python, configure, shutdown, environment } = await import("../src/process.ts")
configure({
  bridge: fileURLToPath(new URL("./fixtures/fake-bridge.py", import.meta.url)),
  config: resolveConfig({ python: vibePython() }),
})
const baseline = () => configure({ config: resolveConfig({ python: vibePython() }) })

const pidFile = join(tmpdir(), `fake-bridge-run-${process.pid}.pid`)
const generate = (scenario) => ({ type: "generate", scenario, pidFile, messages: [], tools: [] })
const readPid = () => parseInt(writeRead(pidFile), 10)
import { readFileSync as _readFileSync } from "node:fs"
function writeRead(path) {
  return _readFileSync(path, "utf8").trim()
}

// The standby worker boots WHILE the request runs (prewarm is fired at
// acquire time), so its pid file is normally written before run() resolves -
// but under load the standby can be slower than the request. A one-shot read
// then returns STALE content from an earlier test and the assertions compare
// the wrong pids (exactly the CI flake this helper eliminates): reading the
// standby registration must WAIT for it. `previous` (optional) waits for a
// pid OTHER than the given one - two standbys share one warm file.
const warmFileDefault = process.env.FAKE_BRIDGE_WARM_PID_FILE
async function waitForWarmPid(path, previous) {
  const start = Date.now()
  for (;;) {
    try {
      const pid = parseInt(_readFileSync(path, "utf8").trim(), 10)
      if (Number.isInteger(pid) && pid !== previous) return pid
    } catch {}
    if (Date.now() - start > 5000) {
      throw new Error(`the standby worker did not register its pid within 5s (${path})`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}
const collect = () => {
  const events = []
  return { events, emit: (event) => events.push(event) }
}

let tempDirs = []
beforeEach(() => {
  tempDirs.push(mkdtempSync(join(tmpdir(), "vibe-test-")))
})
afterEach(() => {
  shutdown()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("run() resolves a catalog event and exposes it to the caller", async () => {
  const { events, emit } = collect()
  await run({ type: "probe" }, emit, new AbortController().signal)
  assert.equal(events.at(-1).type, "catalog")
  assert.equal(events.at(-1).source, "remote")
})

test("run() streams text and reasoning events before the result", async () => {
  const { events, emit } = collect()
  await run(generate("stream"), emit, new AbortController().signal)
  assert.deepEqual(
    events.map((event) => event.type),
    ["reasoning", "text", "text", "result"],
  )
  assert.equal(events.at(-1).finish_reason, "stop")
})

test("run() rejects with the bridge error as an APICallError carrying the status", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error"), emit, new AbortController().signal),
    (error) => APICallError.isInstance(error) && error.message === "boom from fake bridge" && error.statusCode === 402,
  )
})

test("run() rejects a rate-limited call with the forwarded headers on the APICallError", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error-headers"), emit, new AbortController().signal),
    (error) =>
      APICallError.isInstance(error) &&
      error.statusCode === 429 &&
      error.message.includes("Status 429") &&
      error.responseHeaders["retry-after"] === "5" &&
      error.responseHeaders["retry-after-ms"] === "5000" &&
      error.responseHeaders["x-ratelimit-remaining-req-minute"] === "0" &&
      error.url === "https://api.mistral.ai/v1/chat/completions" &&
      // Retryability and no request body: OpenCode owns retries, and the
      // user's prompt must never ride along on the error object (privacy).
      error.isRetryable === true &&
      error.requestBodyValues === undefined,
  )
})

test("a 429 error event puts only the serving account into cooldown", async () => {
  resetAutoState()
  const accountA = { name: "A", id: "mistral-vibe-a", main: false, credentials: join(tmpdir(), "a.json") }
  const before = Date.now()
  await assert.rejects(
    run(generate("bridge-error-headers"), collect().emit, new AbortController().signal, accountA),
    (error) => APICallError.isInstance(error) && error.statusCode === 429,
  )
  const a = autoState("mistral-vibe-a")
  assert.ok(a.cooldownUntil > before, "account A must carry a cooldown after its 429")
  // retry-after-ms 5000, honored through the forwarded headers and clamped to
  // at most 15 minutes by noteRateLimit.
  assert.ok(a.cooldownUntil <= before + 15_000)
  assert.equal(a.rateLimitCount, 1, "the 429 enters A's rolling window")
  assert.equal(autoState("mistral-vibe-b").cooldownUntil, 0, "account B must stay cooldown-free")
})

test("a 429 without an account records the default account's cooldown", async () => {
  resetAutoState()
  const before = Date.now()
  await assert.rejects(
    run(generate("bridge-error-headers"), collect().emit, new AbortController().signal),
    (error) => APICallError.isInstance(error) && error.statusCode === 429,
  )
  assert.ok(autoState("default").cooldownUntil > before, "the keyless 429 lands on the default account")
})

test("run() resolves a budget request with the terminal budget event", async () => {
  const { events, emit } = collect()
  await run({ type: "budget" }, emit, new AbortController().signal)
  assert.deepEqual(
    events.map((event) => event.type),
    ["budget"],
  )
  assert.equal(events[0].usage_percentage, 42.5)
  assert.equal(events[0].initial_budget, 10)
  assert.equal(events[0].currency, "USD")
})

test("run() rejects an error event without status as a plain Error", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("bridge-error-no-status"), emit, new AbortController().signal),
    (error) =>
      error instanceof Error &&
      !APICallError.isInstance(error) &&
      error.name === "Error" &&
      error.message === "no status in this failure",
  )
})

test("run() rejects invalid JSON from the bridge", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("invalid-json"), emit, new AbortController().signal), (error) =>
    /Invalid response from the Mistral Vibe bridge/.test(error.message),
  )
})

test("run() rejects events that fail the protocol schema, naming the failing field", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("schema-invalid"), emit, new AbortController().signal),
    (error) =>
      /Invalid response from the Mistral Vibe bridge/.test(error.message) &&
      /schema error at models\.0\./.test(error.message),
  )
})

test("run() rejects data emitted after the final event", async () => {
  const { emit } = collect()
  await assert.rejects(
    run(generate("data-after-terminal"), emit, new AbortController().signal),
    (error) => error.message === "Data after final Vibe response",
  )
})

test("run() rejects when the bridge exits without a final event", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("no-terminal"), emit, new AbortController().signal), (error) =>
    /stopped before completing/.test(error.message),
  )
})

test("run() rejects on a nonzero exit code", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("nonzero-exit"), emit, new AbortController().signal), (error) =>
    /stopped before completing/.test(error.message),
  )
})

test("run() rejects trailing bytes after the final event", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("trailing-bytes"), emit, new AbortController().signal), (error) =>
    /stopped before completing/.test(error.message),
  )
})

test("run() rejects an oversized protocol message", async () => {
  const { emit } = collect()
  await assert.rejects(run(generate("oversized"), emit, new AbortController().signal), (error) =>
    /oversized protocol message/.test(error.message),
  )
})

test("run() aborts a hanging bridge with the signal reason", async () => {
  const abort = new AbortController()
  abort.abort(new Error("user pressed escape"))
  await assert.rejects(
    run(generate("hang"), collect().emit, abort.signal),
    (error) => error.message === "user pressed escape",
  )
})

test("run() aborts mid-flight when the signal fires later", async () => {
  const abort = new AbortController()
  // Abort deterministically on the first streamed event instead of a timer:
  // mid-flight by construction, no load-sensitive wait.
  const events = []
  const emit = (event) => {
    events.push(event)
    abort.abort(new Error("cancelled mid-flight"))
  }
  await assert.rejects(run(generate("hang"), emit, abort.signal), (error) => error.message === "cancelled mid-flight")
  assert.equal(events.length, 1, "the abort must fire after the first event, mid-flight")
})

test("run() rejects when the Python executable cannot start", async () => {
  configure({ config: resolveConfig({ python: "Z:\\definitely\\not\\an\\executable.exe" }) })
  try {
    await assert.rejects(
      run(generate(), collect().emit, new AbortController().signal),
      (error) => /Cannot start the Mistral Vibe Python environment/.test(error.message) && /ENOENT/.test(error.message),
    )
  } finally {
    baseline()
  }
})

test("a prewarmed worker is reused by the next generate request", async () => {
  // A per-test warm file: the read below must observe THIS test's standby,
  // never stale content from an earlier test's standby.
  const warmPidFile = join(tempDirs[tempDirs.length - 1], "warm.pid")
  process.env.FAKE_BRIDGE_WARM_PID_FILE = warmPidFile
  try {
    const first = collect()
    await run(generate(), first.emit, new AbortController().signal)
    const coldPid = readPid()
    // The standby worker spawned for the next request registers its pid.
    const warmPid = await waitForWarmPid(warmPidFile)
    assert.ok(warmPid, "prewarm worker must register its pid")
    assert.notEqual(warmPid, coldPid)

    const second = collect()
    await run(generate(), second.emit, new AbortController().signal)
    assert.equal(readPid(), warmPid, "second request must reuse the warm worker")

    const third = collect()
    await run(generate(), third.emit, new AbortController().signal)
    assert.notEqual(readPid(), warmPid, "third request takes the next warm worker")
  } finally {
    process.env.FAKE_BRIDGE_WARM_PID_FILE = warmFileDefault
  }
})

test("changing the environment discards the warm worker", async () => {
  const previous = process.env.VIBE_TEST_ENV_MARKER
  process.env.VIBE_TEST_ENV_MARKER = "one"
  try {
    const one = collect()
    await run(generate(), one.emit, new AbortController().signal)
    const pidOne = readPid()

    process.env.VIBE_TEST_ENV_MARKER = "two"
    const two = collect()
    await run(generate(), two.emit, new AbortController().signal)
    assert.notEqual(readPid(), pidOne, "env change must prevent warm reuse")
  } finally {
    // Restore even when an assertion fails: the leftover marker would change
    // environment() for every later test in this file.
    if (previous === undefined) delete process.env.VIBE_TEST_ENV_MARKER
    else process.env.VIBE_TEST_ENV_MARKER = previous
  }
})

test("environment() reflects a changed environment", () => {
  const before = environment()
  const previous = process.env.VIBE_TEST_ENV_MARKER
  process.env.VIBE_TEST_ENV_MARKER = "changed"
  try {
    assert.notEqual(environment(), before)
  } finally {
    if (previous === undefined) delete process.env.VIBE_TEST_ENV_MARKER
    else process.env.VIBE_TEST_ENV_MARKER = previous
  }
})

test("python() prefers the python option", async () => {
  assert.equal(await python(), vibePython())
})

test("python() resolves a sibling interpreter next to the vibe launcher", async () => {
  const dir = tempDirs[tempDirs.length - 1]
  const launcher = join(dir, "vibe")
  writeFileSync(launcher, "")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  writeFileSync(join(dir, "python.exe"), "")
  try {
    // python() resolves the launcher through the native async realpath, which
    // expands 8.3 short path components (GitHub runners expose TMP as
    // C:\Users\RUNNER~1). The expectation must use the exact same resolver.
    const realDir = dirname(await realpath(launcher))
    assert.equal(await python(), join(realDir, "python.exe"))
  } finally {
    baseline()
  }
})

test("python() falls back to the interpreter in the shebang", async () => {
  const dir = tempDirs[tempDirs.length - 1]
  const launcher = join(dir, "vibe")
  writeFileSync(launcher, "#!/custom/python\n")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  try {
    assert.equal(await python(), "/custom/python")
  } finally {
    baseline()
  }
})

test("python() tolerates a CRLF shebang line", async () => {
  const dir = tempDirs[tempDirs.length - 1]
  const launcher = join(dir, "vibe")
  // Windows tooling can write launchers with CRLF endings; the trailing \r
  // must not become part of the interpreter path (spawn would fail ENOENT).
  writeFileSync(launcher, "#!/custom/python\r\n")
  configure({ config: resolveConfig({ vibePath: launcher }) })
  try {
    assert.equal(await python(), "/custom/python")
  } finally {
    baseline()
  }
})

test("python() throws when no Vibe installation can be found", async () => {
  const previousPath = process.env.PATH
  // Discovery reads os.homedir(), which follows USERPROFILE on Windows and
  // HOME everywhere else - override BOTH so the isolation holds on any
  // platform (the old USERPROFILE-only override was Windows-only).
  const previousProfile = process.env.USERPROFILE
  const previousHome = process.env.HOME
  configure({ config: resolveConfig({}) })
  process.env.PATH = join(tempDirs[tempDirs.length - 1], "empty")
  mkdirSync(process.env.PATH, { recursive: true })
  const emptyHome = join(tempDirs[tempDirs.length - 1], "home")
  mkdirSync(emptyHome, { recursive: true })
  process.env.USERPROFILE = emptyHome
  process.env.HOME = emptyHome
  try {
    await assert.rejects(python(), (error) => /Python environment was not found/.test(error.message))
  } finally {
    baseline()
    process.env.PATH = previousPath
    process.env.USERPROFILE = previousProfile
    process.env.HOME = previousHome
  }
})

// --- prewarm pool (multi-account T3) ---

test("the prewarm pool keeps one worker per account with no cross-account reuse", async () => {
  const accountA = { name: "A", id: "mistral-vibe-a", main: false, credentials: join(tmpdir(), "a.json") }
  const accountB = { name: "B", id: "mistral-vibe-b", main: false, credentials: join(tmpdir(), "b.json") }
  const request = (pidFile) => ({ type: "generate", scenario: "stream", pidFile, messages: [], tools: [] })
  const pidOf = (path) => parseInt(writeRead(path), 10)
  const dir = tempDirs[tempDirs.length - 1]
  // One warm file per test, observed through waitForWarmPid: a one-shot read
  // raced the standby's boot and compared stale content (the CI flake).
  const warmPidFile = join(dir, "warm.pid")
  process.env.FAKE_BRIDGE_WARM_PID_FILE = warmPidFile
  try {
    // First run per account: cold spawn + that account's standby registers.
    await run(request(join(dir, "a1.pid")), collect().emit, new AbortController().signal, accountA)
    const standbyA = await waitForWarmPid(warmPidFile)
    await run(request(join(dir, "b1.pid")), collect().emit, new AbortController().signal, accountB)
    // Both accounts share this file; wait for the pid that is NOT A's standby.
    const standbyB = await waitForWarmPid(warmPidFile, standbyA)
    assert.notEqual(standbyA, standbyB, "each account gets its own standby worker")

    // Second run per account: must REUSE that account's own standby - not the
    // other account's, and not a fresh cold spawn.
    await run(request(join(dir, "a2.pid")), collect().emit, new AbortController().signal, accountA)
    assert.equal(pidOf(join(dir, "a2.pid")), standbyA, "account A reuses ITS standby")
    await run(request(join(dir, "b2.pid")), collect().emit, new AbortController().signal, accountB)
    assert.equal(pidOf(join(dir, "b2.pid")), standbyB, "account B reuses ITS standby")
  } finally {
    process.env.FAKE_BRIDGE_WARM_PID_FILE = warmFileDefault
  }
})
