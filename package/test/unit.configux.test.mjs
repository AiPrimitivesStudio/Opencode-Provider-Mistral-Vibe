import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { join } from "node:path"

// The config-ux pure module (plan-config-ux-02-execution.md T1, D3, and the
// accounts-own-stores design, plugin fates P26-P44): every test runs offline -
// the module never writes a config file and never deletes a credential store
// (tests (9) and (11) read the source and assert it stays that way), and every
// steer words the ALL-NAMED store semantics: every account is a named account
// with its own file_keyring.<slug>.json and its own <slug>/<model> namespace -
// no account is ever special and no steer ever names the original store.
const {
  parseAccountsArg,
  validateRename,
  buildAddInstruction,
  buildRemoveInstruction,
  buildRenameInstruction,
  copyOutcomeLine,
} = await import("../src/configux.ts")

const { validateNewAccountName, resolveConfig } = await import("@aiprimitivesstudio/mistral-vibe-runtime/config")

const STORE_WORK = join(homedir(), ".vibe", "file_keyring.work.json")
const STORE_PERSONAL = join(homedir(), ".vibe", "file_keyring.personal.json")
const STORE_TEAM = join(homedir(), ".vibe", "file_keyring.team.json")
const STORE_SIDE = join(homedir(), ".vibe", "file_keyring.side.json")

// The pinned D3 reload/restart wording (byte-exact, never rewrapped).
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

const work = { name: "Work", id: "mistral-vibe-work", credentials: STORE_WORK }
const personal = { name: "Personal", id: "mistral-vibe-personal", credentials: STORE_PERSONAL }

// (1) parse add
test("(1) parseAccountsArg: add parses the name after the verb", () => {
  assert.deepEqual(parseAccountsArg("add Work", [work]), { verb: "add", name: "Work", copyLogin: false })
  assert.deepEqual(
    parseAccountsArg("  add   Work  ", [work]),
    { verb: "add", name: "Work", copyLogin: false },
    "the text is trimmed and split on whitespace runs",
  )
})

// (1b) the optional --copy-login flag: accepted on add only, position free
test("(1b) parseAccountsArg: the optional --copy-login flag is accepted on add only, position free", () => {
  assert.deepEqual(parseAccountsArg("add Work --copy-login", [work]), { verb: "add", name: "Work", copyLogin: true })
  assert.deepEqual(
    parseAccountsArg("add --copy-login Work", [work]),
    { verb: "add", name: "Work", copyLogin: true },
    "the flag is recognized before the name too (the remove flag's convention)",
  )
  assert.deepEqual(
    parseAccountsArg("add Work", [work]),
    { verb: "add", name: "Work", copyLogin: false },
    "no flag means no copy - no copy code runs at all",
  )
  for (const text of ["add Work extra", "add Work --copy-login extra", "add --copy-login", "add"]) {
    assert.equal(
      parseAccountsArg(text, [work]).verb,
      "usage",
      `"${text}" is not exactly one name (+ the optional flag)`,
    )
  }
  assert.equal(
    parseAccountsArg("remove Work --copy-login", [work]).verb,
    "usage",
    "--copy-login is not accepted on remove",
  )
  assert.equal(
    parseAccountsArg("rename Work Personal --copy-login", [work]).verb,
    "usage",
    "--copy-login is not accepted on rename",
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

// (7) buildAddInstruction content: the COMPLETE all-named resolved-array proposal, surgical edit, reload-on-save, the launch-now chain
test("(7) buildAddInstruction: the complete all-named array (every existing account in configured order, the new entry last), surgical edit, pinned reload/restart wording, the launch-now chain", () => {
  const accounts = resolveConfig({ accounts: [{ name: "Work" }, { name: "Personal" }] }).accounts
  const draft = validateNewAccountName("Studio", accounts)
  assert.equal(draft.ok, true, "the draft account validates")
  const message = buildAddInstruction(draft.draft, accounts)
  assert.ok(
    message.includes("set the `accounts` array of the opencode-mistral-vibe plugin options to exactly"),
    "the edit sets the COMPLETE array, not just an appended entry",
  )
  assert.ok(message.includes('{ "name": "Work" }'), "the existing Work entry is proposed")
  assert.ok(message.includes('{ "name": "Personal" }'), "the existing Personal entry is proposed")
  assert.ok(message.includes('{ "name": "Studio" }'), "the new entry is proposed")
  const order = ['{ "name": "Work" }', '{ "name": "Personal" }', '{ "name": "Studio" }']
  for (let index = 1; index < order.length; index++) {
    assert.ok(message.indexOf(order[index - 1]) < message.indexOf(order[index]), `${order[index - 1]} comes first`)
  }
  assert.ok(!message.includes('"main"'), "no entry ever carries a main flag - every entry is a named account")
  assert.ok(!/\bmain\b/i.test(message), "the add steer has no main wording left at all")
  assert.ok(
    !message.includes('{ "name": "Mistral Vibe" }'),
    "no fabricated fallback entry - only the real configured accounts and the new one",
  )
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
  assert.ok(message.includes("Currently configured accounts: Work, Personal."), "the configured accounts are listed")
  const idempotent = buildAddInstruction(work, accounts)
  assert.ok(idempotent.includes("already configured"), "an already-configured name is recognized (D3 idempotent path)")
  assert.ok(
    idempotent.includes("/opencode-mistral-vibe:accounts login Work"),
    "the idempotent steer points at the login verb",
  )
  assert.ok(!idempotent.includes('{ "name": "Work" }'), "the idempotent steer carries no edit instruction")
  const bare = buildAddInstruction(validateNewAccountName("Solo", []).draft, [])
  assert.ok(
    bare.includes('[\n  { "name": "Solo" }\n]'),
    "with nothing configured the proposal is exactly the one new named entry",
  )
  assert.ok(!/\bmain\b/i.test(bare), "the bare proposal has no main entry")
  assert.ok(!bare.includes('{ "name": "Mistral Vibe" }'), "the bare proposal fabricates no fallback entry")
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

// (7c) the rename is UNIFORM: EVERY account's rename is the config edit + the store-file rename + the namespace move - no config-only branch for any account
test("(7c) buildRenameInstruction is uniform: every account's rename moves its own store file and its namespace", () => {
  const team = { name: "Team", id: "mistral-vibe-team", credentials: STORE_TEAM }
  const side = { name: "Side", id: "mistral-vibe-side", credentials: STORE_SIDE }
  for (const [account, draft, oldSlug, newSlug] of [
    [work, { name: "Personal", id: "mistral-vibe-personal", credentials: STORE_PERSONAL }, "work", "personal"],
    [personal, team, "personal", "team"],
    [team, side, "team", "side"],
  ]) {
    const message = buildRenameInstruction(account.name, draft.name, account, draft)
    assert.ok(message.includes("do both of these"), "every rename is the config edit AND the store-file rename")
    assert.ok(
      message.includes(`{ "name": "${account.name}" }`) && message.includes(`{ "name": "${draft.name}" }`),
      "the config edit",
    )
    assert.ok(message.includes(account.credentials), "the exact old store path - the account's OWN store, uniformly")
    assert.ok(message.includes(draft.credentials), "the exact new store path")
    assert.ok(message.includes(account.id), "the old account id")
    assert.ok(message.includes(draft.id), "the new account id")
    assert.ok(
      message.includes(`mistral-vibe/${oldSlug}/<model> becomes mistral-vibe/${newSlug}/<model>`),
      "the namespace move: model references follow the rename for every account",
    )
    assert.ok(
      message.includes("Rename the account's credential store file"),
      "the store-file rename instruction is unconditional",
    )
    assert.ok(!message.includes("config edit only"), "no config-only rename for any account")
    assert.ok(!message.includes("cosmetic only"), "no cosmetic-only promise for any account")
    assert.ok(
      !/file_keyring\.json/.test(message),
      "no rename steer ever names the ORIGINAL store - every account's store is its own",
    )
    assert.ok(message.includes("reloads them on save (config.updated)"), "the reload wording")
    assert.ok(message.includes("opencode service restart"), "the restart fallback")
  }
})

// (8) buildRemoveInstruction keep-by-default names the account's OWN store path, uniformly
test("(8) buildRemoveInstruction keep-by-default: the account's own store path is named and kept, uniformly", () => {
  const message = buildRemoveInstruction("Work", work, { deleteCredentials: false })
  assert.ok(message.includes('{ "name": "Work" }'), "the fragment to remove")
  assert.ok(message.includes(STORE_WORK), "the account's own store path is named")
  assert.ok(message.includes("KEPT"), "the store is kept")
  assert.ok(!/delete the file/i.test(message), "no deletion instruction without the flag")
  assert.ok(message.includes("catalog:mistral-vibe-work"), "the stored catalog keys are documented")
  assert.ok(
    message.includes("the account's card disappears from /connect"),
    "the removal names the /connect card, not a provider",
  )
  assert.ok(!message.includes("the provider disappears"), "no provider-disappears wording - the one provider stays")
  assert.ok(
    !message.includes("at least one"),
    "the old at-least-one-account clause is gone - an empty accounts array is a valid state",
  )
  assert.ok(
    !/file_keyring\.json/.test(message),
    "no remove steer ever names the ORIGINAL store - no account's store is the original one",
  )
})

// (9) buildRemoveInstruction with the flag: the agent-side deletion under the permission gate, uniform for every account
test("(9) buildRemoveInstruction with --delete-credentials: the agent-side deletion under the permission gate, uniform", () => {
  const message = buildRemoveInstruction("Work", work, { deleteCredentials: true })
  assert.ok(message.includes(STORE_WORK), "the account's own store path to delete is named")
  assert.ok(message.includes("explicitly confirms"), "the deletion waits for the user's explicit confirmation")
  assert.ok(message.includes("permission"), "opencode's permission machinery gates the deletion")
  assert.ok(message.includes("never deletes"), "the plugin itself never deletes credential stores")
  assert.ok(
    !/ORIGINAL/i.test(message),
    "the ORIGINAL-store warning suffix is gone - the deletion instruction is uniform",
  )
  assert.ok(!/file_keyring\.json/.test(message), "the deletion names only the account's own store")
  const source = readFileSync(fileURLToPath(new URL("../src/configux.ts", import.meta.url)), "utf8")
  assert.ok(
    !/\bunlink(Sync)?\b|\brm(Sync)?\b|\bwriteFile(Sync)?\b/.test(source),
    "the module never deletes or writes files - the deletion is agent-side only",
  )
})

// (10) validateRename: unknown old, invalid new, old==new; ok resolves case-insensitively, by id, and EVERY draft carries its own store
test("(10) validateRename: unknown old, invalid new, old==new; ok resolves case-insensitively, by id, every draft carries its own store", () => {
  const accounts = [work, personal, { name: "Team", id: "mistral-vibe-team", credentials: STORE_TEAM }]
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
  const reservedNew = validateRename("work", "main", accounts)
  assert.equal(reservedNew.ok, false)
  assert.match(
    reservedNew.cause,
    /reserved/,
    'the reserved name "main" is rejected here too - no account is ever called main',
  )
  const ok = validateRename("work", "Aurora", accounts)
  assert.deepEqual(
    ok,
    {
      ok: true,
      account: work,
      draft: {
        name: "Aurora",
        id: "mistral-vibe-aurora",
        credentials: join(homedir(), ".vibe", "file_keyring.aurora.json"),
      },
    },
    "the old name resolves case-insensitively; the draft carries the new derived store",
  )
  const byId = validateRename("mistral-vibe-personal", "Side", accounts)
  assert.equal(byId.ok, true, "the old name also resolves by provider id (the command's name-or-id matching)")
  assert.equal(byId.account.name, "Personal")
  assert.equal(
    byId.draft.credentials,
    join(homedir(), ".vibe", "file_keyring.side.json"),
    "the uniform draft always carries the new account's own store path",
  )
  assert.notEqual(
    byId.draft.credentials,
    undefined,
    "no draft ever carries undefined credentials - the exception is gone",
  )
})

// (11) source-level: the module is all-named - no originalStorePath, no isMain, no credentials === undefined, no main anywhere
test("(11) source-level: the module is all-named - no originalStorePath, no isMain, no credentials === undefined, no main flag anywhere", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/configux.ts", import.meta.url)), "utf8")
  assert.ok(
    !source.includes("originalStorePath"),
    "no originalStorePath import or use - no steer ever names the original store",
  )
  assert.ok(
    !/credentials\s*===\s*undefined/.test(source),
    "no credentials === undefined predicate - every account's credentials are always defined",
  )
  assert.ok(!/\bisMain\b/.test(source), "no isMain predicate - no account is special")
  assert.ok(!/\.main\b/.test(source), "no .main property access anywhere")
  assert.ok(!source.includes('"main"'), 'no "main" flag is ever emitted or named')
  assert.ok(!/credentials\?\./.test(source), "no optional-credentials fallback - every store path is the account's own")
})

// (12) the --copy-login steer: the add message carries the REAL copy outcome with the read-only promise; without the flag no copy wording at all
test("(12) the --copy-login steer: the real copy outcome inline with the read-only promise; without the flag no copy wording at all", () => {
  const accounts = resolveConfig({ accounts: [{ name: "Work" }, { name: "Personal" }] }).accounts
  const draft = validateNewAccountName("Studio", accounts).draft

  const plain = buildAddInstruction(draft, accounts)
  assert.ok(!/copy/i.test(plain), "without --copy-login the steer carries no copy wording - no copy code runs at all")

  const outcome = { status: "copied" }
  const withCopy = buildAddInstruction(draft, accounts, { copyOutcome: outcome })
  assert.ok(withCopy.includes(copyOutcomeLine(outcome, draft)), "the real copy outcome line is carried verbatim")
  assert.ok(/never modified/.test(withCopy), "the steer says the original store is only read, never modified")
  assert.ok(!/\bmain\b/i.test(withCopy), "the copy steer is all-named too")

  const copied = copyOutcomeLine({ status: "copied" }, draft)
  assert.match(copied, /copied/i, "copied")
  assert.ok(copied.includes(draft.credentials), "the new account's own store (the copy target) is named")
  assert.match(copied, /file_keyring\.json/, "the original store is named as the read-only SOURCE")
  assert.match(copied, /never modified/, "the original store is only read, never modified")
  const absent = copyOutcomeLine({ status: "skipped-source-absent" }, draft)
  assert.match(absent, /no original store/i, "no original store found")
  assert.match(absent, /starts fresh/, "so the sign-in starts fresh")
  assert.ok(absent.includes(draft.credentials), "the fresh sign-in targets the account's own store")
  const exists = copyOutcomeLine({ status: "skipped-target-exists" }, draft)
  assert.match(exists, /already exists/, "the target already exists")
  assert.match(exists, /nothing was overwritten/i, "so nothing was overwritten")
  const failed = copyOutcomeLine({ status: "error", cause: "EACCES: the real fs cause" }, draft)
  assert.match(failed, /EACCES: the real fs cause/, "the real fs error is carried, never masked")
  assert.ok(/never modified/.test(failed), "even the failure wording carries the read-only promise")
})
