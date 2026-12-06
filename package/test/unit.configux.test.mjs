import assert from "node:assert/strict"
import { test } from "node:test"
import { EventEmitter } from "node:events"
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

// The config-ux pure module (plan-config-ux-02-execution.md T1, citing D2/D3/A3):
// every test runs offline through injected deps - the module never spawns a real
// opener, never writes a config file and never deletes a credential store (the
// only real-filesystem probes are the deliberate existsDefault checks in the
// final restore test, confined to a temp directory created and removed here).
const {
  parseAccountsArg,
  validateRename,
  buildAddInstruction,
  buildRemoveInstruction,
  buildRenameInstruction,
  buildConfigOpenSteer,
  discoverConfigFile,
  openWithDefaultApp,
  _setConfigUxDeps,
} = await import("../src/configux.ts")

const { validateNewAccountName } = await import("../src/config.ts")
const { originalStorePath } = await import("../src/accounts.ts")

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

// (3) parse bare/unknown -> usage; add/remove/rename are the three verbs
test("(3) parseAccountsArg: bare and unknown input steer usage; exactly the three D1 verbs are recognized", () => {
  for (const text of ["", "   ", "frobnicate", "add", "remove", "rename", "remove Work --delete-credentials extra"]) {
    assert.deepEqual(parseAccountsArg(text, [work]), { verb: "usage" }, `"${text}" must steer usage`)
  }
  assert.equal(parseAccountsArg("add Work", []).verb, "add")
  assert.equal(parseAccountsArg("remove Work", []).verb, "remove")
  assert.equal(parseAccountsArg("rename Work Personal", []).verb, "rename")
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
  assert.match(reserved.cause, /mistral-vibe-auto/)
  assert.match(reserved.cause, /reserved/)
  const duplicateId = validateNewAccountName("work", [{ name: "Other", id: "mistral-vibe-work", credentials: "x" }])
  assert.equal(duplicateId.ok, false)
  assert.match(duplicateId.cause, /same provider id "mistral-vibe-work"/)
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

// (7) buildAddInstruction content: exact fragment, surgical edit, reload-on-save, login chain, restart fallback
test("(7) buildAddInstruction: exact fragment, surgical edit, pinned reload/restart wording, login chain", () => {
  const message = buildAddInstruction(work, ["Mistral Vibe"])
  assert.ok(message.includes('{ "name": "Work" }'), "the exact JSON fragment is named")
  assert.ok(message.includes("surgically"), "the edit is surgical")
  assert.ok(message.includes("preserve every comment"), "comments/JSONC survive the edit")
  assert.ok(message.includes("accounts"), "the accounts array is named")
  assert.ok(message.includes(RELOAD_RESTART), "the pinned D3 reload/restart wording appears verbatim")
  assert.ok(message.includes("/opencode-mistral-vibe:login Work"), "the login chain is the ending instruction")
  assert.ok(message.includes("Currently configured accounts: Mistral Vibe."), "the configured accounts are listed")
  const order = ['{ "name": "Work" }', "reloads them on save", "/opencode-mistral-vibe:login Work"]
  for (let index = 1; index < order.length; index++) {
    assert.ok(message.indexOf(order[index - 1]) < message.indexOf(order[index]), `${order[index - 1]} comes first`)
  }
  const idempotent = buildAddInstruction(work, ["Mistral Vibe", "work"])
  assert.ok(idempotent.includes("already configured"), "an already-configured name is recognized (D3 idempotent path)")
  assert.ok(idempotent.includes("/opencode-mistral-vibe:login Work"), "the idempotent steer points at the login")
  assert.ok(!idempotent.includes('{ "name": "Work" }'), "the idempotent steer carries no edit instruction")
  assert.ok(
    buildAddInstruction(work, []).includes("Currently configured accounts: none."),
    "no configured accounts renders as none",
  )
})

// (7b) buildRenameInstruction for a NAMED account: config edit + exact old and new store paths + both provider ids
test("(7b) buildRenameInstruction named account: config edit + exact store paths + both provider ids", () => {
  const draft = { name: "Personal", id: "mistral-vibe-personal", credentials: STORE_PERSONAL }
  const message = buildRenameInstruction("Work", "Personal", work, draft)
  assert.ok(message.includes('{ "name": "Work" }') && message.includes('{ "name": "Personal" }'), "the config edit")
  assert.ok(message.includes(STORE_WORK), "the exact old store path")
  assert.ok(message.includes(STORE_PERSONAL), "the exact new store path")
  assert.ok(message.includes("mistral-vibe-work"), "the old provider id")
  assert.ok(message.includes("mistral-vibe-personal"), "the new provider id")
  assert.ok(message.includes("reloads them on save (config.updated)"), "the reload wording")
  assert.ok(message.includes("opencode service restart"), "the restart fallback")
})

// (7c) buildRenameInstruction for the MAIN account: config-only, the untouched original store named
test("(7c) buildRenameInstruction main account: config-only, the untouched original store named", () => {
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
  assert.ok(message.includes("mistral-vibe becomes mistral-vibe-personal"), "both provider ids are named")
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
  assert.match(invalidNew.cause, /mistral-vibe-auto/, "the new name's real validation cause surfaces")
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
  assert.equal(byId.ok, true, "the old name also resolves by provider id (index.ts lines 408-410 pattern)")
  assert.equal(byId.account.name, "Personal")
  const mainRename = validateRename("Mistral Vibe", "Primary", accounts)
  assert.deepEqual(
    mainRename,
    { ok: true, account: main, draft: { name: "Primary", id: "mistral-vibe-primary", credentials: undefined } },
    "the main account's draft keeps credentials undefined - the main-account exception",
  )
})

// (11) buildConfigOpenSteer with path
test("(11) buildConfigOpenSteer success: the exact path, the OS default app and the OPENCODE_CONFIG caveat", () => {
  const path = join(homedir(), ".config", "opencode", "opencode.json")
  const message = buildConfigOpenSteer(path, true)
  assert.ok(message.includes(path), "the exact opened path")
  assert.ok(message.includes("OPENCODE_CONFIG"), "the caveat is stated")
  assert.ok(message.includes("default app"), "the opener is the OS default app")
})

// (12) buildConfigOpenSteer failure with the real cause
test("(12) buildConfigOpenSteer failures: the real cause inline; none-found describes the search", () => {
  const launchFailure = buildConfigOpenSteer("C:\\cfg\\opencode.json", false, "spawn xdg-open ENOENT")
  assert.ok(launchFailure.includes("C:\\cfg\\opencode.json"), "the found path")
  assert.ok(launchFailure.includes("spawn xdg-open ENOENT"), "the real cause")
  assert.ok(
    buildConfigOpenSteer("C:\\cfg\\opencode.json", false).includes("the error was not reported"),
    "a missing cause says so instead of rendering undefined",
  )
  const noneFound = buildConfigOpenSteer(undefined, false)
  assert.ok(noneFound.includes("opencode.json"), "the searched names are described")
  assert.ok(noneFound.includes(".opencode"), "the .opencode locations are described")
  assert.ok(noneFound.includes("OPENCODE_CONFIG"), "the override hint")
  assert.ok(
    buildConfigOpenSteer(undefined, false, "the exists probe failed with EACCES").includes(
      "the exists probe failed with EACCES",
    ),
    "a discovery failure carries its real cause too",
  )
})

// (13) discoverConfigFile walk-up hit (direct and .opencode)
test("(13) discoverConfigFile walks up: a direct hit in the start dir and a .opencode hit above it", async () => {
  const directBase = join(tmpdir(), "configux-fake-direct")
  const directDir = join(directBase, "project")
  const direct = join(directDir, "opencode.json")
  assert.equal(
    await discoverConfigFile(directDir, { exists: (path) => path === direct }),
    direct,
    "the direct hit in the start directory wins",
  )
  const nestedBase = join(tmpdir(), "configux-fake-nested")
  const nested = join(nestedBase, "project", ".opencode", "opencode.jsonc")
  assert.equal(
    await discoverConfigFile(join(nestedBase, "project", "sub"), { exists: (path) => path === nested }),
    nested,
    "the walk-up finds the .opencode hit one level above the start dir",
  )
  const bothDir = join(tmpdir(), "configux-fake-both", "project")
  const bothDirect = join(bothDir, "opencode.jsonc")
  const bothNested = join(bothDir, ".opencode", "opencode.json")
  assert.equal(
    await discoverConfigFile(bothDir, { exists: (path) => path === bothDirect || path === bothNested }),
    bothDirect,
    "the direct file wins over the .opencode file in the same directory",
  )
})

// (14) discoverConfigFile global-dir fallback and none-found -> undefined; a real exists error propagates
test("(14) discoverConfigFile: global fallback (json before jsonc), none-found -> undefined, real errors propagate", async () => {
  const globalJson = join(homedir(), ".config", "opencode", "opencode.json")
  const globalJsonc = join(homedir(), ".config", "opencode", "opencode.jsonc")
  assert.equal(
    await discoverConfigFile(join(tmpdir(), "configux-fake-global"), { exists: (path) => path === globalJson }),
    globalJson,
    "the global config dir is the fallback after the walk-up finds nothing",
  )
  assert.equal(
    await discoverConfigFile(join(tmpdir(), "configux-fake-global"), { exists: (path) => path === globalJsonc }),
    globalJsonc,
    "opencode.jsonc is a global candidate too",
  )
  assert.equal(
    await discoverConfigFile(join(tmpdir(), "configux-fake-global"), {
      exists: (path) => path === globalJson || path === globalJsonc,
    }),
    globalJson,
    "opencode.json wins over opencode.jsonc",
  )
  assert.equal(
    await discoverConfigFile(join(tmpdir(), "configux-fake-none"), { exists: () => false }),
    undefined,
    "nothing found anywhere -> undefined",
  )
  await assert.rejects(
    discoverConfigFile("bad\0start"),
    (error) => error.code === "ERR_INVALID_ARG_VALUE",
    "a real exists error propagates as the real cause - never masked as not-found",
  )
})

// (15) openWithDefaultApp argv per platform via the injected spawn + error-event rejection with the real cause
test("(15) openWithDefaultApp: the opener matrix per platform; the error event rejects with the real cause", async () => {
  const target = join(tmpdir(), "configux-fake-open", "opencode.json")
  const spawnArgs = (platformName) => {
    const captured = {}
    const spawn = (command, args, options) => {
      captured.command = command
      captured.args = args
      captured.options = options
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit("close"))
      return child
    }
    return { captured, run: () => openWithDefaultApp(target, { spawn, platform: () => platformName }) }
  }
  const win32 = spawnArgs("win32")
  await win32.run()
  assert.deepEqual(win32.captured, {
    command: "cmd",
    args: ["/c", "start", "", target],
    options: { detached: true, stdio: "ignore", windowsHide: true },
  })
  const darwin = spawnArgs("darwin")
  await darwin.run()
  assert.deepEqual(darwin.captured, {
    command: "open",
    args: [target],
    options: { detached: true, stdio: "ignore", windowsHide: true },
  })
  const linux = spawnArgs("linux")
  await linux.run()
  assert.deepEqual(linux.captured, {
    command: "xdg-open",
    args: [target],
    options: { detached: true, stdio: "ignore", windowsHide: true },
  })
  const fallback = spawnArgs("sunos")
  await fallback.run()
  assert.equal(fallback.captured.command, "xdg-open", "an unknown platform falls back to xdg-open")
  const child = new EventEmitter()
  child.unref = () => {}
  const failure = openWithDefaultApp(target, { spawn: () => child, platform: () => "linux" })
  queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" })))
  await assert.rejects(
    failure,
    (error) => error.code === "ENOENT" && error.message === "spawn xdg-open ENOENT",
    "the error event rejects with the real cause",
  )
})

// (16) _setConfigUxDeps(undefined) restores the production reads
test("(16) _setConfigUxDeps(undefined) restores the production reads", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "configux-restore-"))
  try {
    const seeded = join(tempDir, "opencode.json")
    writeFileSync(seeded, "{}")
    let opened = false
    _setConfigUxDeps({
      exists: () => false,
      platform: () => "darwin",
      spawn: () => {
        opened = true
        const child = new EventEmitter()
        child.unref = () => {}
        queueMicrotask(() => child.emit("close"))
        return child
      },
    })
    assert.equal(await discoverConfigFile(tempDir), undefined, "the seeded exists wins over the real filesystem")
    await openWithDefaultApp(seeded)
    assert.equal(opened, true, "the seeded spawn and platform are used when no deps arrive")
    _setConfigUxDeps(undefined)
    assert.equal(
      await discoverConfigFile(tempDir),
      seeded,
      "after the restore the production exists probe finds the file",
    )
    await assert.doesNotReject(
      discoverConfigFile(join(tempDir, "absent-subdir")),
      "the production exists maps ENOENT to false instead of throwing",
    )
    const captured = {}
    await openWithDefaultApp(seeded, {
      spawn: (command, args, options) => {
        captured.command = command
        captured.args = args
        captured.options = options
        const child = new EventEmitter()
        child.unref = () => {}
        queueMicrotask(() => child.emit("close"))
        return child
      },
    })
    assert.ok(
      ["cmd", "open", "xdg-open"].includes(captured.command),
      "the production platform default is restored (the real node:os platform)",
    )
    assert.equal(
      captured.args[captured.args.length - 1],
      seeded,
      "the restored opener matrix still opens the given path",
    )
    assert.deepEqual(captured.options, { detached: true, stdio: "ignore", windowsHide: true })
    _setConfigUxDeps(undefined)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})
