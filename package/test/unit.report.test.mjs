import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

// The /opencode-mistral-vibe:report draft builder (plan-report-issue.md D1/D2/D3):
// every test runs offline through injected deps, and test 8 pins the structural
// guarantee that the builder reads nothing from disk beyond package metadata.
const { collectReport, buildReportMessage, REPORT_INSTRUCTIONS, LOG_POINTERS, _setReportDeps } =
  await import("../src/report.ts")

const HEADER =
  "opencode-mistral-vibe report: collected data below, delivery instructions at the end - nothing has been posted, the agent drafts the issue with you and posts it only after your explicit approval."

const FIELD_IDS = [
  "what-happened",
  "steps",
  "error",
  "os",
  "opencode-version",
  "install",
  "runtime",
  "login",
  "env",
  "checks",
]

const happyDeps = () => ({
  titleSeed: "Auto provider picks the wrong account",
  version: () => "1.2.3",
  os: () => ({ platform: "win32", release: "10.0.26100", arch: "x64" }),
  appVersion: () => "0.6.2",
  accounts: async () => [
    {
      name: "Mistral Vibe",
      id: "mistral-vibe",
      connected: { ok: true, value: true },
      authenticated: { ok: true, value: true },
    },
  ],
})

// (1) happy path with title seed
test("happy path with title seed: header, title line, field-id sections, pointers, instructions last", async () => {
  const data = await collectReport(happyDeps())
  const message = buildReportMessage(data)
  const lines = message.split("\n")
  assert.equal(lines[0], HEADER, "the header line is the exact D1 text and comes first")
  assert.equal(lines[1], 'Suggested issue title: "Auto provider picks the wrong account"')
  assert.ok(lines.includes("os: Windows"), "the os section carries the bug_report.yml field id")
  assert.ok(lines.includes("opencode-version: 0.6.2"), "the opencode-version section carries its field id")
  assert.ok(lines.includes("Plugin version: 1.2.3"))
  assert.ok(lines.includes("Platform: release 10.0.26100, arch x64"))
  assert.ok(lines.includes("Account statuses:"))
  assert.ok(lines.includes('Account "Mistral Vibe": connected, authenticated'))
  assert.ok(lines.includes("what-happened: <fill from the user in this session>"))
  assert.ok(lines.includes("steps: <fill from the user in this session>"))
  assert.ok(lines.includes("error: <fill from the user in this session>"))
  assert.ok(lines.includes("Rotation: .1/.2/.3 with the oldest dropped"))
  assert.ok(message.endsWith(REPORT_INSTRUCTIONS), "the instruction block is the trailing section")
  const order = [
    HEADER,
    'Suggested issue title: "Auto provider picks the wrong account"',
    "os: Windows",
    "opencode-version: 0.6.2",
    "Plugin version: 1.2.3",
    "Platform: release 10.0.26100, arch x64",
    "Account statuses:",
    "what-happened:",
    "steps:",
    "error:",
    "Diagnostics log pointers",
    REPORT_INSTRUCTIONS,
  ]
  for (let index = 1; index < order.length; index++) {
    assert.ok(
      message.indexOf(order[index - 1]) < message.indexOf(order[index]),
      `order: ${order[index - 1]} must come before ${order[index]}`,
    )
  }
})

// (2) bare run and whitespace-only seed
test("bare run and whitespace-only seed: no title line", async () => {
  for (const titleSeed of [undefined, "", "   ", " \t "]) {
    const data = await collectReport({ ...happyDeps(), titleSeed })
    assert.equal(data.titleSeed, undefined, `a ${JSON.stringify(titleSeed)} seed is a bare run`)
    const message = buildReportMessage(data)
    assert.ok(!message.includes("Suggested issue title:"), "no title line without a seed")
    assert.ok(message.startsWith(HEADER), "the bare run still opens with the header")
  }
})

// (3) version reader throws
test("version reader throws: the real cause renders inline and the message is still assembled", async () => {
  const data = await collectReport({
    ...happyDeps(),
    version: () => {
      throw new Error("EACCES: package.json locked")
    },
  })
  assert.deepEqual(data.pluginVersion, { ok: false, cause: "EACCES: package.json locked" })
  const message = buildReportMessage(data)
  assert.ok(message.includes("Plugin version: unknown (real cause: EACCES: package.json locked)"))
  assert.ok(message.startsWith(HEADER), "the message is still assembled around the failure")
  assert.ok(message.endsWith(REPORT_INSTRUCTIONS), "the failure never truncates the draft")
  const nonError = await collectReport({
    ...happyDeps(),
    version: () => {
      throw "plain string failure"
    },
  })
  assert.deepEqual(nonError.pluginVersion, { ok: false, cause: "plain string failure" })
})

// (4) platform mapping
test("platform mapping: win32/darwin/linux map to Windows/macOS/Linux, anything else renders raw", async () => {
  const messageFor = async (platform) =>
    buildReportMessage(await collectReport({ ...happyDeps(), os: () => ({ platform, release: "r", arch: "a" }) }))
  assert.ok((await messageFor("win32")).includes("\nos: Windows\n"))
  assert.ok((await messageFor("darwin")).includes("\nos: macOS\n"))
  assert.ok((await messageFor("linux")).includes("\nos: Linux\n"))
  assert.ok((await messageFor("sunos")).includes("\nos: sunos\n"), "an unknown platform renders raw")
})

// (5) os reader throws
test("os reader throws: inline failure in the os and Platform sections", async () => {
  const data = await collectReport({
    ...happyDeps(),
    os: () => {
      throw new Error("os exploded")
    },
  })
  assert.deepEqual(data.platform, { ok: false, cause: "os exploded" })
  const message = buildReportMessage(data)
  assert.ok(message.includes("os: unknown (real cause: os exploded)"))
  assert.ok(message.includes("Platform: unknown (real cause: os exploded)"))
})

// (6) appVersion throws
test("appVersion throws: inline failure in the opencode-version section", async () => {
  const data = await collectReport({
    ...happyDeps(),
    appVersion: () => {
      throw new Error("app version read failed")
    },
  })
  assert.deepEqual(data.opencodeVersion, { ok: false, cause: "app version read failed" })
  assert.ok(buildReportMessage(data).includes("opencode-version: unknown (real cause: app version read failed)"))
})

// (7) account variants
test("account variants: every state and failure renders with its real cause or state", async () => {
  const data = await collectReport({
    ...happyDeps(),
    accounts: async () => [
      {
        name: "Main",
        id: "mistral-vibe",
        connected: { ok: true, value: true },
        authenticated: { ok: true, value: true },
      },
      {
        name: "Alpha",
        id: "mistral-vibe-alpha",
        connected: { ok: true, value: true },
        authenticated: { ok: true, value: false },
      },
      {
        name: "Ghost",
        id: "mistral-vibe-ghost",
        connected: { ok: true, value: false },
        authenticated: { ok: false, cause: "no catalog loaded yet" },
      },
      {
        name: "Fresh",
        id: "mistral-vibe-fresh",
        connected: { ok: true, value: true },
        authenticated: { ok: false, cause: "no catalog loaded yet" },
      },
      {
        name: "Broken",
        id: "mistral-vibe-broken",
        connected: { ok: false, cause: "integration read failed" },
        authenticated: { ok: true, value: true },
      },
      {
        name: "Noted",
        id: "mistral-vibe-noted",
        connected: { ok: true, value: true },
        authenticated: { ok: true, value: true },
        note: "last refresh failed",
      },
    ],
  })
  const message = buildReportMessage(data)
  assert.ok(message.includes('Account "Main": connected, authenticated'))
  assert.ok(message.includes('Account "Alpha": connected, not authenticated'))
  assert.ok(message.includes('Account "Ghost": not connected'), "a disconnected account reports just that")
  assert.ok(message.includes('Account "Fresh": connected, no catalog loaded yet'))
  assert.ok(
    message.includes(
      'Account "Broken": connection status unavailable (real cause: integration read failed), authenticated',
    ),
  )
  assert.ok(message.includes('Account "Noted": connected, authenticated (note: last refresh failed)'))
  const failed = await collectReport({
    ...happyDeps(),
    accounts: async () => {
      throw new Error("accounts exploded")
    },
  })
  assert.deepEqual(failed.accounts, { ok: false, cause: "accounts exploded" })
  assert.ok(buildReportMessage(failed).includes("Account statuses: unavailable (real cause: accounts exploded)"))
  const empty = await collectReport({ ...happyDeps(), accounts: async () => [] })
  assert.ok(buildReportMessage(empty).includes("Account statuses: no accounts are configured"))
})

// (8) log pointer lines exact + the structural no-read guarantee
test("log pointer lines are exact and no log content ever appears", async () => {
  const data = await collectReport(happyDeps())
  const message = buildReportMessage(data)
  assert.deepEqual(LOG_POINTERS, {
    path: join(homedir(), ".vibe", "opencode-mistral-vibe-errors.log"),
    maxBytes: 100000,
    rotations: 3,
  })
  const expected = [
    "Diagnostics log pointers (facts only; this command never reads the log itself):",
    `Path: ${LOG_POINTERS.path}`,
    "Cap: 100000 bytes (100 KB) per file",
    "Rotation: .1/.2/.3 with the oldest dropped",
    "Redaction: every record passes redact_secrets before it is written; credential material appears as <redacted>",
    "Footprint: at most 4 files x 100 KB",
    "OpenCode's own managed plugin logs are an additional agent-consultable source.",
  ].join("\n")
  assert.ok(message.includes(expected), `the pointer section must be exactly the pointer facts, got:\n${message}`)
  const source = readFileSync(fileURLToPath(new URL("../src/report.ts", import.meta.url)), "utf8")
  assert.ok(!source.includes("node:fs"), "report.ts must not import node:fs")
  assert.ok(!/readFileSync|readFile\(|existsSync|openSync/.test(source), "no file reads beyond package metadata")
})

// (9) instruction block verbatim as the trailing section
test("instruction block: the D3 text verbatim as the trailing section", async () => {
  const message = buildReportMessage(await collectReport(happyDeps()))
  assert.ok(message.endsWith(`\n\n${REPORT_INSTRUCTIONS}`))
  const needles = [
    "INSTRUCTIONS FOR DRAFTING AND DELIVERING THIS ISSUE",
    "Target repository: AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe",
    "Issues URL: https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues",
    "New-issue URL: https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe/issues/new",
    "Template: bug_report.yml, the label bug applies itself",
    ...FIELD_IDS,
    "Privacy: never include credential material of any kind",
    "Approval: before posting anything, show the user the complete draft (title and full body)",
    "state which GitHub account you will post as",
    "get the user's explicit approval",
    "Logs: the data draft lists the bridge diagnostics log path",
    "your own file tools",
    "Delivery: deliver with whatever tooling you have available",
    "gh issue create",
    "template=bug_report.yml",
    "nothing is lost",
  ]
  for (const needle of needles) {
    assert.ok(REPORT_INSTRUCTIONS.includes(needle), `the instructions must contain: ${needle}`)
  }
})

// (10) field-id labels exactly match the bug_report.yml ids
test("field-id labels exactly match the bug_report.yml ids; no other field-id labels appear", async () => {
  const message = buildReportMessage(await collectReport(happyDeps()))
  const labels = [...message.matchAll(/^([a-z][a-z-]*):/gm)].map((match) => match[1])
  assert.deepEqual([...new Set(labels)], ["os", "opencode-version", "what-happened", "steps", "error"])
})

// (11) assembly order and single-message shape
test("assembly order and single-message shape", async () => {
  const message = buildReportMessage(await collectReport(happyDeps()))
  assert.equal(message.split(HEADER).length, 2, "exactly one header line")
  assert.equal(message.split(REPORT_INSTRUCTIONS).length, 2, "exactly one instruction block")
  assert.equal(message.split("Diagnostics log pointers").length, 2, "exactly one pointer section")
  const order = [
    HEADER,
    "os: Windows",
    "opencode-version: 0.6.2",
    "Plugin version: 1.2.3",
    "Platform: release 10.0.26100, arch x64",
    "Account statuses:",
    "what-happened:",
    "steps:",
    "error:",
    "Diagnostics log pointers",
    REPORT_INSTRUCTIONS,
  ]
  let position = -1
  for (const section of order) {
    const next = message.indexOf(section, position + 1)
    assert.ok(next > position, `section order: ${section} must follow the previous section`)
    position = next
  }
})

// (12) _setReportDeps(undefined) restores production defaults
test("_setReportDeps(undefined) restores the production defaults", async () => {
  _setReportDeps({
    titleSeed: "Seeded by the seam",
    version: () => "9.9.9",
    os: () => ({ platform: "darwin", release: "24.0.0", arch: "arm64" }),
  })
  const seeded = await collectReport({})
  assert.deepEqual(seeded.pluginVersion, { ok: true, value: "9.9.9" })
  assert.deepEqual(seeded.platform, { ok: true, value: { platform: "darwin", release: "24.0.0", arch: "arm64" } })
  assert.equal(seeded.titleSeed, "Seeded by the seam")
  assert.ok(buildReportMessage(seeded).includes("os: macOS"))
  _setReportDeps(undefined)
  const production = await collectReport({})
  assert.equal(production.titleSeed, undefined)
  assert.equal(production.pluginVersion.ok, true, "the production default reads the real package version")
  assert.match(production.pluginVersion.value, /^\d+\.\d+\.\d+/)
  assert.equal(production.platform.ok, true, "the production default reads node:os")
  assert.ok(
    ["win32", "darwin", "linux", "sunos", "freebsd", "openbsd", "android", "aix"].includes(
      production.platform.value.platform,
    ),
  )
  assert.equal(production.opencodeVersion.ok, false, "without the command wiring the real cause renders inline")
  assert.ok(production.opencodeVersion.cause.length > 0)
  assert.equal(production.accounts.ok, false, "without the command wiring the real cause renders inline")
  assert.ok(production.accounts.cause.length > 0)
})

// (12) all-named source guard: the AccountReport type carries NO main field.
// The flag was the "main account" special case; every account is now named and
// the renderer never sees a main flag. Source-level: the type line is gone.
test("all-named source guard: report.ts's AccountReport has no main field", async () => {
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const source = readFileSync(fileURLToPath(new URL("../src/report.ts", import.meta.url)), "utf8")
  const accountReport = source.slice(
    source.indexOf("export interface AccountReport"),
    source.indexOf("}", source.indexOf("export interface AccountReport")),
  )
  assert.ok(
    accountReport.length > 0 && !/\bmain\b/.test(accountReport),
    "the AccountReport interface must not declare a main field",
  )
  assert.ok(
    !source.includes("main: boolean") && !/\bmain\b/.test(source),
    "report.ts carries no main anywhere (no field, no copy, no label)",
  )
})
