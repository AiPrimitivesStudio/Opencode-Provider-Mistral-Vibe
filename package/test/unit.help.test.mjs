import assert from "node:assert/strict"
import { test } from "node:test"

// The /opencode-mistral-vibe:help message builder (plan-help-command.md):
// every test runs offline; the options-defaults sync guard asserts the
// rendered defaults against resolveConfig({}) from src/config.ts, so the
// help text can never drift from the real configuration surface.
const { COMMAND_SUMMARY, OPTIONS_SUMMARY, HELP_LINKS, buildHelpMessage, _setHelpDeps } = await import("../src/help.ts")
const { resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")

const REPO = "https://github.com/AiPrimitivesStudio/Opencode-Provider-Mistral-Vibe"
const HEADER_OK = "opencode-mistral-vibe help - installed version 1.2.3"
const FOOTER = "The commands above are the plugin's complete surface - run the one that fits your task."

const COMMAND_LINES = [
  "/opencode-mistral-vibe:version - the version report",
  "/opencode-mistral-vibe:report [text] - the bug-report handoff",
  "/opencode-mistral-vibe:help - this command",
]

// (1) the three static constants
test("COMMAND_SUMMARY lists exactly the nine live commands; OPTIONS_SUMMARY exactly the eight options", () => {
  assert.deepEqual(COMMAND_SUMMARY, [
    { name: "version", args: "", description: "the version report" },
    { name: "report", args: "[text]", description: "the bug-report handoff" },
    { name: "help", args: "", description: "this command" },
    {
      name: "status",
      args: "",
      description:
        "Show per-account connection, budget, usage limits, cooldowns, catalog sources, the runtime line and the zero-spend health probes",
    },
    { name: "models", args: "", description: "the per-account model list with costs" },
    { name: "refresh", args: "", description: "on-demand catalog and budget refresh" },
    {
      name: "accounts",
      args: "add <name> [--copy-login] | remove <name> [--delete-credentials] | rename <old> <new> | login <name>",
      description:
        "add, remove or rename a Vibe account, or run its guided login (the command edits the config itself; the agent steer is the fallback)",
    },
    {
      name: "sidebar-usage",
      args: "",
      description: "Toggle the TUI sidebar's Mistral Vibe usage block between shown and hidden",
    },
    {
      name: "statusbar-usage",
      args: "",
      description: "Toggle the TUI status bar's Mistral Vibe usage data between shown and hidden",
    },
  ])
  assert.deepEqual(
    OPTIONS_SUMMARY.map((option) => option.name),
    ["python", "vibePath", "prewarm", "uv", "basePython", "autoInstall", "updateCheck", "accounts"],
  )
  for (const { description } of [...COMMAND_SUMMARY, ...OPTIONS_SUMMARY]) {
    assert.ok(description.length > 0, "every entry carries a description")
    assert.ok(!description.includes("\n"), "every description is one line")
  }
})

// (2) the message structure
test("the message structure: header first, then Commands, Options, Links, and the footer last", () => {
  const message = buildHelpMessage({ version: () => "1.2.3" })
  const lines = message.split("\n")
  assert.equal(lines[0], HEADER_OK, "the header names the plugin and the injected version")
  for (const section of ["Commands:", "Options:", "Links:"]) {
    assert.equal(message.split(section).length, 2, `"${section}" appears exactly once`)
  }
  assert.equal(lines.at(-1), FOOTER, "the one-line agent footer closes the message")
  const order = [
    HEADER_OK,
    "Commands:",
    COMMAND_LINES[0],
    "Options:",
    `Full option table and examples: ${REPO}/blob/main/docs/reference.md`,
    "Links:",
    `Repository: ${REPO}`,
    FOOTER,
  ]
  let position = -1
  for (const needle of order) {
    const next = message.indexOf(needle, position + 1)
    assert.ok(next > position, `"${needle}" must appear after the previous section`)
    position = next
  }
})

// (3) the command lines
test("the command lines appear exactly once each, in COMMAND_SUMMARY order", () => {
  const message = buildHelpMessage({ version: () => "1.2.3" })
  let position = -1
  for (const line of COMMAND_LINES) {
    const next = message.indexOf(line, position + 1)
    assert.ok(next > position, `"${line}" must appear in order`)
    assert.equal(message.indexOf(line, next + 1), -1, `"${line}" must appear exactly once`)
    position = next
  }
})

// (4) the options lines with the resolveConfig({}) defaults sync guard
test("the options lines render the resolveConfig({}) defaults (sync guard) and the pointer line", () => {
  const message = buildHelpMessage({ version: () => "1.2.3" })
  const lines = message.split("\n")
  const config = resolveConfig({})
  const expectedLabel = (value) =>
    value === undefined
      ? "unset"
      : Array.isArray(value)
        ? value.map((account) => account.name).join(", ")
        : String(value)
  for (const { name, description } of OPTIONS_SUMMARY) {
    const prefix = `${name} (default: `
    const line = lines.find((line) => line.startsWith(prefix))
    assert.ok(line, `the ${name} option line must be present`)
    assert.ok(line.endsWith(` - ${description}`), `the ${name} line carries its description, got: ${line}`)
    const stated = line.slice(prefix.length, line.length - `) - ${description}`.length)
    assert.equal(
      stated,
      expectedLabel(config[name]),
      `the ${name} default shown in the help must equal the resolveConfig({}) default`,
    )
  }
  assert.ok(
    lines.some((line) => line === `Full option table and examples: ${HELP_LINKS.reference}`),
    "the Options section points at docs/reference.md for the full table and examples",
  )
})

// (5) the links
test("HELP_LINKS carries the five URLs exactly and the message lists them all", () => {
  assert.deepEqual(HELP_LINKS, {
    repository: REPO,
    readme: `${REPO}/blob/main/README.md`,
    reference: `${REPO}/blob/main/docs/reference.md`,
    internals: `${REPO}/blob/main/docs/internals.md`,
    issues: `${REPO}/issues`,
  })
  const message = buildHelpMessage({ version: () => "1.2.3" })
  for (const url of Object.values(HELP_LINKS)) {
    assert.ok(message.includes(url), `the message must list ${url}`)
  }
})

// (6) the version-failure inline rendering (never masked, never thrown)
test("a version-read failure renders the real cause inline and the message is still assembled", () => {
  const failed = buildHelpMessage({
    version: () => {
      throw new Error("EACCES: package.json locked")
    },
  })
  assert.equal(
    failed.split("\n")[0],
    "opencode-mistral-vibe help - installed version unknown (real cause: EACCES: package.json locked)",
  )
  for (const section of ["Commands:", "Options:", "Links:"]) {
    assert.ok(failed.includes(section), `${section} survives the failure`)
  }
  assert.ok(failed.endsWith(FOOTER), "the failure never truncates the message")
  const nonError = buildHelpMessage({
    version: () => {
      throw "plain string failure"
    },
  })
  assert.ok(nonError.includes("unknown (real cause: plain string failure)"))
})

// (7) the _setHelpDeps(undefined) restore
test("_setHelpDeps(undefined) restores the production defaults", () => {
  _setHelpDeps({ version: () => "9.9.9" })
  assert.ok(buildHelpMessage().includes("installed version 9.9.9"), "the seam feed drives the header")
  assert.ok(
    !buildHelpMessage({ version: () => "1.2.3" }).includes("9.9.9"),
    "an explicit deps reader wins over the seam",
  )
  _setHelpDeps(undefined)
  const header = buildHelpMessage().split("\n")[0]
  assert.match(
    header,
    /^opencode-mistral-vibe help - installed version \d+\.\d+\.\d+$/,
    "the production default reads the real package version",
  )
})

// (8) the accounts option summary is all-named (the design's wording): unset or
// empty accounts means the plugin serves no accounts until one is added; the
// "single default account" wording is gone; the <slug>/<model> promise stays.
test("the accounts option summary: all-named wording, no single-default-account, the slug/model promise stays", () => {
  const accounts = OPTIONS_SUMMARY.find((option) => option.name === "accounts")
  assert.ok(accounts, "the accounts option is listed")
  assert.ok(
    accounts.description.includes("serves no accounts until one is added"),
    `the empty-accounts wording must be present, got: ${accounts.description}`,
  )
  assert.ok(accounts.description.includes("<slug>/<model>"), "the <slug>/<model> promise stays")
  assert.ok(!accounts.description.includes("single default account"), "the single-default-account wording is gone")
  const message = buildHelpMessage({ version: () => "1.2.3" })
  assert.ok(!message.includes("single default account"), "the rendered help never mentions a single default account")
})
