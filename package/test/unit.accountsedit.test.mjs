import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, beforeEach, afterEach } from "node:test"

// The accounts command's programmatic config editor: the surgical,
// comment-preserving edit of the plugin's `accounts` array, done by the
// command itself (no sanctioned config-write API exists - options arrive as
// Readonly). Every failure returns { ok: false, cause } and writes NOTHING:
// the command then falls back to the agent steer with the real cause inline.

const { _setAccountsEditDeps, stageAccountsWrite, renameCredentialStore } = await import("../src/accountsedit.ts")

// The real config shape: a `plugins` ARRAY of { package, options } entries,
// ours carrying options.accounts. JSONC with comments, CRLF like the real file.
const singleLine = (names) =>
  `{\r\n  // the global config\r\n  "plugins": [\r\n    {\r\n      "package": "./plugins/mistral-usage"\r\n    },\r\n    {\r\n      "package": "@aiprimitivesstudio/opencode-mistral-vibe@latest",\r\n      "options": {\r\n        "python": "C:\\\\python.exe",\r\n        "accounts": [{ "name": ${JSON.stringify(names[0])} }, { "name": ${JSON.stringify(names[1])} }]\r\n      }\r\n    }\r\n  ],\r\n  // keep every other key\r\n  "model": "mistral-vibe/gamma/mistral-medium-3.5"\r\n}\r\n`

const multiLine = (names) =>
  `{\n  "plugins": [\n    {\n      "package": "@aiprimitivesstudio/opencode-mistral-vibe",\n      "options": {\n        "accounts": [\n          { "name": ${JSON.stringify(names[0])} },\n          { "name": ${JSON.stringify(names[1])} }\n        ]\n      }\n    }\n  ]\n}\n`

let home
let project
const isolate = () => {
  home = mkdtempSync(join(tmpdir(), "acc-home-"))
  project = mkdtempSync(join(tmpdir(), "acc-proj-"))
  _setAccountsEditDeps({ home, cwd: project, env: {} })
}
const restore = () => {
  _setAccountsEditDeps(undefined)
  rmSync(home, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}

beforeEach(isolate)
afterEach(restore)

test("stageAccountsWrite splices the accounts array single-line, preserving every comment", () => {
  const path = join(home, ".config", "opencode", "opencode.json")
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(path, singleLine(["Gamma", "Delta"]), "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }, { name: "Delta" }, { name: "Epsilon" }], {
    current: [{ name: "Gamma" }, { name: "Delta" }],
  })
  assert.equal(staged.ok, true, `stage must succeed, got: ${staged.ok ? "" : staged.cause}`)
  const outcome = staged.apply()
  assert.equal(outcome.ok, true, `apply must succeed: ${outcome.ok ? "" : outcome.cause}`)
  const after = readFileSync(path, "utf8")
  assert.ok(after.includes("// the global config"), "the leading comment survives")
  assert.ok(after.includes("./plugins/mistral-usage"), "the other plugin entry survives")
  assert.ok(
    after.includes('"accounts": [{ "name": "Gamma" }, { "name": "Delta" }, { "name": "Epsilon" }]'),
    `the single-line array is replaced in place, got: ${after.split("\r\n").find((l) => l.includes("accounts"))}`,
  )
  assert.ok(after.includes('"python": "C:\\\\python.exe"'), "unrelated option bytes survive")
  assert.ok(after.endsWith("}\r\n"), "the file's CRLF endings survive")
  const backups = readdirSync(join(home, ".config", "opencode")).filter((f) => f.startsWith("opencode.json.bak-"))
  assert.equal(backups.length, 1, "one timestamped backup is created before the write")
})

test("stageAccountsWrite keeps the multi-line layout and indentation", () => {
  const path = join(home, ".config", "opencode", "opencode.json")
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(path, multiLine(["Gamma", "Delta"]), "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [{ name: "Gamma" }, { name: "Delta" }] })
  assert.equal(staged.ok, true)
  assert.equal(staged.apply().ok, true)
  const after = readFileSync(path, "utf8")
  assert.ok(
    after.includes('          { "name": "Gamma" }\n'),
    "the remaining entry keeps the original ten-space indentation",
  )
})

test("stageAccountsWrite refuses ambiguity: two files define the plugin's accounts", () => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(join(home, ".config", "opencode", "opencode.json"), singleLine(["Gamma", "Delta"]), "utf8")
  writeFileSync(join(project, "opencode.json"), singleLine(["Gamma", "Delta"]), "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [{ name: "Gamma" }, { name: "Delta" }] })
  assert.equal(staged.ok, false)
  assert.match(staged.cause, /two config files define it/, "the cause names the ambiguity, never guessing one")
})

test("stageAccountsWrite fails when no config file carries the plugin's accounts", () => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(
    join(home, ".config", "opencode", "opencode.json"),
    `{\n  "plugins": [\n    { "package": "@aiprimitivesstudio/opencode-mistral-vibe@latest", "options": {} }\n  ]\n}\n`,
    "utf8",
  )
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [] })
  assert.equal(staged.ok, false)
  assert.match(staged.cause, /no config file defines the opencode-mistral-vibe accounts array/)
})

test("stageAccountsWrite never writes when the file is not valid JSONC", () => {
  const path = join(home, ".config", "opencode", "opencode.json")
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(path, `{ "plugins": [ not json`, "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [{ name: "Gamma" }] })
  assert.equal(staged.ok, false)
  assert.match(staged.cause, /could not be parsed/, "the real parse failure is the cause")
  assert.equal(readFileSync(path, "utf8"), `{ "plugins": [ not json`, "nothing was written")
  assert.equal(readdirSync(join(home, ".config", "opencode")).length, 1, "no backup, no temp file")
})

test("stageAccountsWrite refuses when the current accounts do not match the file (never the wrong entry)", () => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  const path = join(home, ".config", "opencode", "opencode.json")
  writeFileSync(path, singleLine(["Gamma", "Delta"]), "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [{ name: "SomeoneElse" }] })
  assert.equal(staged.ok, false)
  assert.match(staged.cause, /does not match the configured accounts/, "the anchor check names the mismatch")
  assert.ok(readFileSync(path, "utf8").includes('"Delta"'), "the file is untouched")
})

test("apply is atomic: a failing write leaves the original file and no temp behind", () => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  const path = join(home, ".config", "opencode", "opencode.json")
  const before = singleLine(["Gamma", "Delta"])
  writeFileSync(path, before, "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [{ name: "Gamma" }, { name: "Delta" }] })
  assert.equal(staged.ok, true)
  _setAccountsEditDeps({
    home,
    cwd: project,
    env: {},
    writeFileSync: (target, data) => {
      if (String(target).endsWith(".tmp-accounts")) throw new Error("EACCES: disk on fire")
      writeFileSync(target, data)
    },
  })
  const outcome = staged.apply()
  assert.equal(outcome.ok, false)
  assert.match(outcome.cause, /disk on fire/, "the real write failure is the cause")
  assert.equal(readFileSync(path, "utf8"), before, "the original file is untouched")
  assert.equal(readdirSync(join(home, ".config", "opencode")).filter((f) => f.includes(".tmp-")).length, 0)
})

test("renameCredentialStore moves the file and reports the real failure when the source is gone", () => {
  const from = join(home, "file_keyring.gamma.json")
  const to = join(home, "file_keyring.epsilon.json")
  writeFileSync(from, "store-bytes", "utf8")
  assert.deepEqual(renameCredentialStore(from, to), { ok: true })
  assert.ok(!existsSync(from) && existsSync(to), "the store moved")
  assert.equal(readFileSync(to, "utf8"), "store-bytes", "the bytes are unchanged")
  const missing = renameCredentialStore(join(home, "nope.json"), join(home, "other.json"))
  assert.equal(missing.ok, false)
  assert.match(missing.cause, /nope\.json/, "the cause names the real path")
})

test("the project file wins over the global one when only it defines accounts", () => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  const globalPath = join(home, ".config", "opencode", "opencode.json")
  const globalBefore = `{\n  // global, plugin without accounts\n  "plugins": [{ "package": "@aiprimitivesstudio/opencode-mistral-vibe@latest", "options": { "prewarm": false } }]\n}\n`
  writeFileSync(globalPath, globalBefore, "utf8")
  writeFileSync(join(project, "opencode.json"), singleLine(["Gamma", "Delta"]), "utf8")
  const staged = stageAccountsWrite([{ name: "Gamma" }, { name: "Delta" }, { name: "Epsilon" }], {
    current: [{ name: "Gamma" }, { name: "Delta" }],
  })
  assert.equal(staged.ok, true)
  assert.equal(staged.apply().ok, true)
  assert.ok(readFileSync(join(project, "opencode.json"), "utf8").includes("Epsilon"))
  assert.equal(readFileSync(globalPath, "utf8"), globalBefore, "the global file is byte-for-byte untouched")
})

test("stageAccountsWrite honors OPENCODE_CONFIG, .jsonc candidates and block comments with escaped quotes", () => {
  // OPENCODE_CONFIG points at a .jsonc file with a block comment and an
  // escaped quote inside a string - the JSONC strip must survive both.
  const dir = join(home, "custom")
  mkdirSync(dir, { recursive: true })
  const custom = join(dir, "opencode.jsonc")
  writeFileSync(
    custom,
    `{ /* block comment with [ and ] inside */\n  "note": "an escaped \\" quote",\n  "plugins": [\n    { "package": "@aiprimitivesstudio/opencode-mistral-vibe@latest", "options": { "accounts": [{ "name": "Gamma" }] } }\n  ]\n}\n`,
    "utf8",
  )
  _setAccountsEditDeps({ home, cwd: project, env: { OPENCODE_CONFIG: custom } })
  const staged = stageAccountsWrite([{ name: "Gamma" }, { name: "Delta" }], { current: [{ name: "Gamma" }] })
  assert.equal(staged.ok, true, staged.ok ? "" : staged.cause)
  assert.equal(staged.apply().ok, true)
  const after = readFileSync(custom, "utf8")
  assert.ok(after.includes("/* block comment with [ and ] inside */"), "the block comment survives")
  assert.ok(after.includes('{ "name": "Gamma" }, { "name": "Delta" }'), "the single-line style is kept")
})

test("stageAccountsWrite tries every accounts occurrence and splices only the validated one", () => {
  // Two "accounts" keys: the first belongs to another plugin and must NOT
  // change; the second is ours. The per-occurrence semantic validation is
  // what prevents the wrong splice.
  const path = join(home, ".config", "opencode", "opencode.json")
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  writeFileSync(
    path,
    `{\n  "plugins": [\n    { "package": "./plugins/other", "options": { "accounts": [{ "name": "NotOurs" }] } },\n    { "package": "@aiprimitivesstudio/opencode-mistral-vibe@latest", "options": { "accounts": [{ "name": "Gamma" }] } }\n  ]\n}\n`,
    "utf8",
  )
  const staged = stageAccountsWrite([{ name: "Gamma" }, { name: "Delta" }], { current: [{ name: "Gamma" }] })
  assert.equal(staged.ok, true, staged.ok ? "" : staged.cause)
  assert.equal(staged.apply().ok, true)
  const after = readFileSync(path, "utf8")
  assert.ok(after.includes('"accounts": [{ "name": "NotOurs" }]'), "the other plugin's accounts array is untouched")
  assert.ok(after.includes('"accounts": [{ "name": "Gamma" }, { "name": "Delta" }'), "only our array changed")
})

test("stageAccountsWrite reports the real read failure and never writes", () => {
  mkdirSync(join(home, ".config", "opencode"), { recursive: true })
  const path = join(home, ".config", "opencode", "opencode.json")
  writeFileSync(path, singleLine(["Gamma", "Delta"]), "utf8")
  _setAccountsEditDeps({
    home,
    cwd: project,
    env: {},
    readFileSync: () => {
      throw new Error("EBUSY: file locked")
    },
  })
  const staged = stageAccountsWrite([{ name: "Gamma" }], { current: [{ name: "Gamma" }, { name: "Delta" }] })
  assert.equal(staged.ok, false)
  assert.match(staged.cause, /EBUSY: file locked/, "the real read failure is the cause")
  assert.ok(readFileSync(path, "utf8").includes('"Delta"'), "the file is untouched")
})

test("renameCredentialStore refuses to overwrite an existing target and reports a real rename failure", () => {
  const from = join(home, "file_keyring.gamma.json")
  const to = join(home, "file_keyring.epsilon.json")
  writeFileSync(from, "a", "utf8")
  writeFileSync(to, "b", "utf8")
  const clash = renameCredentialStore(from, to)
  assert.equal(clash.ok, false)
  assert.match(clash.cause, /refusing to overwrite/, "a rename never clobbers an existing store")
  assert.equal(readFileSync(to, "utf8"), "b", "the target is unchanged")
  _setAccountsEditDeps({
    home,
    cwd: project,
    env: {},
    renameSync: () => {
      throw new Error("EPERM: rename denied")
    },
  })
  const other = join(home, "file_keyring.other.json")
  writeFileSync(other, "c", "utf8")
  const failed = renameCredentialStore(other, join(home, "file_keyring.moved.json"))
  assert.equal(failed.ok, false)
  assert.match(failed.cause, /EPERM: rename denied/, "the real rename failure is the cause")
})
