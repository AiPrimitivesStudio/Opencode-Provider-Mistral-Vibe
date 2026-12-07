import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { join } from "node:path"

// The config-ux pure module (plan-config-ux-02-execution.md T1, citing D2/D3):
// every test runs offline - the module never writes a config file and never
// deletes a credential store (test (9) reads the source and asserts it stays
// that way).
const { parseAccountsArg, validateRename, buildAddInstruction, buildRemoveInstruction, buildRenameInstruction } =
  await import("../src/configux.ts")

const { validateNewAccountName, resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")
const { originalStorePath } = await import("@aiprimitivesstudio/mistral-vibe-runtime/accounts")

const STORE_WORK = join(homedir(), ".vibe", "file_keyring.work.json")
const STORE_PERSONAL = join(homedir(), ".vibe", "file_keyring.personal.json")

// The pinned D3 reload/restart wording (byte-exact, never rewrapped).
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

const work = { name: "Work", id: "mistral-vibe-work", credentials: STORE_WORK }
const main = { name: "Mistral Vibe", id: "mistral-vibe", credentials: undefined }

// (1) parse add
test("(1) parseAccountsArg: add parses the name after the verb", () => {
  assert.deepEqual(parseAccountsArg("add Work", [work]), { verb: "add", name: "Work" })
  assert.deepEqual(
    parseAccountsArg("  add   Work  ", [work]),
    { verb: "add", name: "Work" },
    "the text is trimmed and split on whitespace runs",
  )
})

// (2) parse remove with and without --delete-credentials
test("(2) parseAccountsArg: remove with and without --delete-credentials, flag position free", () => {
  assert.deepEqual(parseAccountsArg("remove Work", [work]), { verb: "remove", name: "Work", deleteCredentials: false })
  assert.deepEqual(parseAccountsArg("remove Work --delete-credentials", [work]), {
    verb: "remove",
    name: "Work",
    deleteCredentials: true,
  })
  assert.deepEqual(
    parseAccountsArg("remove --delete-credentials Work", [work]),
    { verb: "remove", name: "Work", deleteCredentials: true },
    "the flag is recognized before the name too",
  )
})

// (3) parse bare/unknown -> usage; add/remove/rename/login are the four verbs
test("(3) parseAccountsArg: bare and unknown input steer usage; exactly the four verbs are recognized", () => {
  for (const text of [
    "",
    "   ",
    "frobnicate",
    "add",
    "remove",
    "rename",
    "login",
    "remove Work --delete-credentials extra",
  ]) {
    assert.deepEqual(parseAccountsArg(text, [work]), { verb: "usage" }, `"${text}" must steer usage`)
  }
  assert.equal(parseAccountsArg("add Work", []).verb, "add")
  assert.equal(parseAccountsArg("remove Work", []).verb, "remove")
  assert.equal(parseAccountsArg("rename Work Personal", []).verb, "rename")
  assert.deepEqual(parseAccountsArg("login Work", [work]), { verb: "login", name: "Work" }, "login parses its name")
})

// (4) parse rename with two names and rename with one name -> usage
test("(4) parseAccountsArg: rename with exactly two names parses; other token counts steer usage", () => {
  assert.deepEqual(parseAccountsArg("rename Work Personal", [work]), {
    verb: "rename",
    oldName: "Work",
    newName: "Personal",
  })
  assert.deepEqual(parseAccountsArg("rename Work", [work]), { verb: "usage" }, "rename needs exactly two names")
  assert.deepEqual(
    parseAccountsArg("rename Work Personal Extra", [work]),
    { verb: "usage" },
    "three tokens is not two names",
  )
})

// (5) validateNewAccountName ok with derived id and store path
test("(5) validateNewAccountName ok: the draft carries the trimmed name, the derived id and the store path", () => {
  assert.deepEqual(validateNewAccountName("  Work Account  ", []), {
    ok: true,
    draft: {
      name: "Work Account",
      id: "mistral-vibe-work-account",
      credentials: join(homedir(), ".vibe", "file_keyring.work-account.json"),
    },
  })
})

// (6) validate failures: empty-after-trim, reserved AUTO_PROVIDER_ID, duplicate id, duplicate name
test("(6) validateNewAccountName failures: empty, reserved id, duplicate id, duplicate name case-insensitive", () => {
  const empty = validateNewAccountName("   ", [])
  assert.equal(empty.ok, false)
  assert.match(empty.cause, /empty/i)
  const reserved = validateNewAccountName("auto", [])
  assert.equal(reserved.ok, false)
  assert.match(reserved.cause, /derives the reserved namespace "auto"/)
  assert.match(reserved.cause, /reserved/)
  const duplicateId = validateNewAccountName("work", [{ name: "Other", id: "mistral-vibe-work", credentials: "x" }])
  assert.equal(duplicateId.ok, false)
  assert.match(duplicateId.cause, /same account id "mistral-vibe-work"/)
  const duplicateName = validateNewAccountName("WORK", [work])
  assert.equal(duplicateName.ok, false)
  assert.match(duplicateName.cause, /already configured/)
  assert.match(duplicateName.cause, /"Work"/, "the cause names the existing account")
})

// (6b) rename parse variants: rename ok, missing second name -> usage, unknown verb -> usage
test("(6b) parseAccountsArg rename variants: ok, missing second name -> usage, unknown verb -> usage", () => {
  assert.deepEqual(parseAccountsArg("rename Work Personal", []), {
    verb: "rename",
    oldName: "Work",
    newName: "Personal",
  })
  assert.deepEqual(parseAccountsArg("rename Work", []), { verb: "usage" })
  assert.deepEqual(parseAccountsArg("teleport Work Personal", []), { verb: "usage" })
})

// (7) buildAddInstruction content: the COMPLETE resolved-array proposal, surgical edit, reload-on-save, the launch-now chain
test("(7) buildAddInstruction: the complete resolved array (main first, new entry last), surgical edit, pinned reload/restart wording, the launch-now chain", () => {
  const accounts = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Work" }] }).accounts
  const draft = validateNewAccountName("Studio", accounts)
  assert.equal(draft.ok, true, "the draft account validates")
  const message = buildAddInstruction(draft.draft, accounts)
  assert.ok(
    message.includes("set the `accounts` array of the opencode-mistral-vibe plugin options to exactly"),
    "the edit sets the COMPLETE array, not just an appended entry",
  )
  assert.ok(
    message.includes('{ "name": "Mistral Vibe", "main": true }'),
    "the main entry is proposed first with main: true",
  )
  assert.ok(message.includes('{ "name": "Work" }'), "the existing named entry is proposed")
  assert.ok(message.includes('{ "name": "Studio" }'), "the new entry is proposed")
  const order = ['{ "name": "Mistral Vibe", "main": true }', '{ "name": "Work" }', '{ "name": "Studio" }']
  for (let index = 1; index < order.length; index++) {
    assert.ok(message.indexOf(order[index - 1]) < message.indexOf(order[index]), `${order[index - 1]} comes first`)
  }
  assert.ok(message.includes("surgically"), "the edit is surgical")
  assert.ok(message.includes("preserve every comment"), "comments/JSONC survive the edit")
  assert.ok(message.includes("accounts"), "the accounts array is named")
  assert.ok(message.includes(RELOAD_RESTART), "the pinned D3 reload/restart wording appears verbatim")
  assert.ok(message.includes("launching now"), "the chain says the guided login is launching now")
  assert.ok(
    message.includes("already logged in"),
    "the chain says the account appears already logged in after the reload",
  )
  assert.ok(
    message.includes("as studio/<model>"),
    "the launch-now chain names the account's model namespace inside the one provider",
  )
  assert.ok(!message.includes("/opencode-mistral-vibe:login "), "the removed standalone login command is never named")
  assert.ok(
    message.includes("Currently configured accounts: Mistral Vibe, Work."),
    "the configured accounts are listed",
  )
  const idempotent = buildAddInstruction(work, accounts)
  assert.ok(idempotent.includes("already configured"), "an already-configured name is recognized (D3 idempotent path)")
  assert.ok(
    idempotent.includes("/opencode-mistral-vibe:accounts login Work"),
    "the idempotent steer points at the login verb",
  )
  assert.ok(!idempotent.includes('{ "name": "Work" }'), "the idempotent steer carries no edit instruction")
  const bare = buildAddInstruction(validateNewAccountName("Solo", []).draft, [])
  assert.ok(
    bare.includes('{ "name": "Mistral Vibe", "main": true }'),
    "with nothing configured the proposal still carries the default main entry",
  )
  assert.ok(bare.includes('{ "name": "Solo" }'), "the new entry closes the bare proposal")
  assert.ok(bare.includes("Currently configured accounts: none."), "no configured accounts renders as none")
})

// (7b) buildRenameInstruction for a NAMED account: config edit + exact old and new store paths + both account ids + the namespace consequence
test("(7b) buildRenameInstruction named account: config edit + exact store paths + both account ids + the namespace consequence", () => {
  const draft = { name: "Personal", id: "mistral-vibe-personal", credentials: STORE_PERSONAL }
  const message = buildRenameInstruction("Work", "Personal", work, draft)
  assert.ok(message.includes('{ "name": "Work" }') && message.includes('{ "name": "Personal" }'), "the config edit")
  assert.ok(message.includes(STORE_WORK), "the exact old store path")
  assert.ok(message.includes(STORE_PERSONAL), "the exact new store path")
  assert.ok(message.includes("mistral-vibe-work"), "the old account id")
  assert.ok(message.includes("mistral-vibe-personal"), "the new account id")
  assert.ok(
    message.includes("mistral-vibe/work/<model> becomes mistral-vibe/personal/<model>"),
    "the namespace consequence: model references move to the new namespace",
  )
  assert.ok(message.includes("reloads them on save (config.updated)"), "the reload wording")
  assert.ok(message.includes("opencode service restart"), "the restart fallback")
})

// (7c) buildRenameInstruction for the MAIN account: config-only, the untouched original store named, no model-reference change
test("(7c) buildRenameInstruction main account: config-only, the untouched original store named, cosmetic only", () => {
  const draft = { name: "Personal", id: "mistral-vibe-personal", credentials: undefined }
  const message = buildRenameInstruction("Mistral Vibe", "Personal", main, draft)
  assert.ok(
    message.includes('{ "name": "Mistral Vibe" }') && message.includes('{ "name": "Personal" }'),
    "the config edit",
  )
  assert.ok(message.includes(originalStorePath()), "the original store is named")
  assert.ok(message.includes("untouched"), "the store-untouched note")
  assert.ok(
    !message.includes("Rename the account's credential store file"),
    "no store-rename instruction for the main account",
  )
  assert.ok(message.includes("mistral-vibe becomes mistral-vibe-personal"), "both account ids are named")
  assert.ok(
    message.includes("cosmetic only - no model reference changes"),
    "the main rename guarantees unchanged model references",
  )
  assert.ok(message.includes("reloads them on save (config.updated)"), "the reload wording")
})

// (8) buildRemoveInstruction keep-by-default names the store path (named and main account)
test("(8) buildRemoveInstruction keep-by-default: the store path is named and kept", () => {
  const message = buildRemoveInstruction("Work", work, { deleteCredentials: false })
  assert.ok(message.includes('{ "name": "Work" }'), "the fragment to remove")
  assert.ok(message.includes(STORE_WORK), "the store path is named")
  assert.ok(message.includes("KEPT"), "the store is kept")
  assert.ok(!/delete the file/i.test(message), "no deletion instruction without the flag")
  assert.ok(message.includes("catalog:mistral-vibe-work"), "the stored catalog keys are documented")
  assert.ok(
    message.includes("the account's card disappears from /connect"),
    "the removal names the /connect card, not a provider",
  )
  assert.ok(!message.includes("the provider disappears"), "no provider-disappears wording - the one provider stays")
  const mainMessage = buildRemoveInstruction("Mistral Vibe", main, { deleteCredentials: false })
  assert.ok(mainMessage.includes(originalStorePath()), "the main account's original store path is named")
  assert.ok(mainMessage.includes("KEPT"), "the original store is kept too")
})

// (9) buildRemoveInstruction with the flag: the agent-side deletion under the permission gate
test("(9) buildRemoveInstruction with --delete-credentials: the agent-side deletion under the permission gate", () => {
  const message = buildRemoveInstruction("Work", work, { deleteCredentials: true })
  assert.ok(message.includes(STORE_WORK), "the store path to delete is named")
  assert.ok(message.includes("explicitly confirms"), "the deletion waits for the user's explicit confirmation")
  assert.ok(message.includes("permission"), "opencode's permission machinery gates the deletion")
  assert.ok(message.includes("never deletes"), "the plugin itself never deletes credential stores")
  const mainWithFlag = buildRemoveInstruction("Mistral Vibe", main, { deleteCredentials: true })
  assert.ok(mainWithFlag.includes(originalStorePath()), "the main account's deletion names the original store")
  assert.ok(mainWithFlag.includes("ORIGINAL store"), "the main deletion warns about the original store")
  const source = readFileSync(fileURLToPath(new URL("../src/configux.ts", import.meta.url)), "utf8")
  assert.ok(
    !/\bunlink(Sync)?\b|\brm(Sync)?\b|\bwriteFile(Sync)?\b/.test(source),
    "the module never deletes or writes files - the deletion is agent-side only",
  )
})

// (10) validateRename: unknown old, invalid new, old==new; the ok paths resolve case-insensitively and by id
test("(10) validateRename: unknown old, invalid new, old==new; ok resolves case-insensitively, by id, keeps main", () => {
  const accounts = [main, work, { name: "Personal", id: "mistral-vibe-personal", credentials: STORE_PERSONAL }]
  const unknownOld = validateRename("Ghost", "New", accounts)
  assert.equal(unknownOld.ok, false)
  assert.match(unknownOld.cause, /Unknown account "Ghost"/)
  assert.match(unknownOld.cause, /Work/, "the real cause lists the configured accounts")
  const invalidNew = validateRename("work", "auto", accounts)
  assert.equal(invalidNew.ok, false)
  assert.match(
    invalidNew.cause,
    /derives the reserved namespace "auto"/,
    "the new name's real validation cause surfaces",
  )
  const sameName = validateRename("Work", "WORK", accounts)
  assert.equal(sameName.ok, false)
  assert.match(sameName.cause, /same/i, "renaming to the same name (case-insensitively) is rejected")
  assert.match(validateRename("Ghost", "New", []).cause, /none/, "no configured accounts renders as none")
  const ok = validateRename("work", "Team", accounts)
  assert.deepEqual(
    ok,
    {
      ok: true,
      account: work,
      draft: { name: "Team", id: "mistral-vibe-team", credentials: join(homedir(), ".vibe", "file_keyring.team.json") },
    },
    "the old name resolves case-insensitively; the draft carries the new derived store",
  )
  const byId = validateRename("mistral-vibe-personal", "Side", accounts)
  assert.equal(byId.ok, true, "the old name also resolves by provider id (the command's name-or-id matching)")
  assert.equal(byId.account.name, "Personal")
  const mainRename = validateRename("Mistral Vibe", "Primary", accounts)
  assert.deepEqual(
    mainRename,
    { ok: true, account: main, draft: { name: "Primary", id: "mistral-vibe-primary", credentials: undefined } },
    "the main account's draft keeps credentials undefined - the main-account exception",
  )
})
