import assert from "node:assert/strict"
import { test } from "node:test"
import { onboardLogin } from "../src/accounts.ts"

// The guided login (v2 - the Windows OIDC keyring bug redesign):
// the PLUGIN launches `vibe --setup` with the environment the bug demands
// (mistralai/mistral-vibe#841: the default Windows Credential Manager
// rejects the ~2KB OIDC blob, CredWrite WinError 1783 - a bare setup ALWAYS
// fails on Windows), and VIBE_FILE_KEYRING_PATH points the login DIRECTLY
// at the account's own store. No backup/restore dance: the original store
// is never in the flow. The launch env + the store polling are injectable.

const namedAccount = {
  name: "Alpha",
  id: "mistral-vibe-alpha",
  main: false,
  credentials: "C:/x/file_keyring.alpha.json",
}

function deps(storeContent) {
  const launched = []
  let reads = 0
  return {
    launched,
    deps: {
      pollMs: 1,
      timeoutMs: 60,
      loginBinary: () => "C:/runtime/Scripts/vibe.exe",
      launch: async (binary, env) => {
        launched.push({ binary, env })
      },
      read: async () => (reads++ === 0 ? "EXISTING" : storeContent),
    },
  }
}

test("onboardLogin launches setup with the Windows keyring fix env + the account's store path", async () => {
  const { launched, deps: d } = deps("NEW-LOGIN")
  const result = await onboardLogin(namedAccount, d)
  assert.equal(result, "completed")
  assert.equal(launched.length, 1, "the plugin launches the setup itself")
  const env = launched[0].env
  assert.equal(env.VIBE_CLI_OIDC_ENABLED, "1")
  assert.equal(env.PYTHON_KEYRING_BACKEND, "vibe_file_keyring.FileKeyring", "the file keyring is selected (bug #841)")
  assert.ok(
    (env.PYTHONPATH ?? "").includes("src"),
    "the keyring backend is importable from the plugin's own src directory (shipped, not hand-provisioned)",
  )
  assert.equal(env.VIBE_FILE_KEYRING_PATH, namedAccount.credentials, "the login writes DIRECTLY to the account's store")
})

test("onboardLogin for the main account writes to the ORIGINAL store (no VIBE_FILE_KEYRING_PATH)", async () => {
  const main = { name: "Mistral Vibe", id: "mistral-vibe", main: true, credentials: undefined }
  const { launched, deps: d } = deps("NEW-LOGIN")
  const result = await onboardLogin(main, d)
  assert.equal(result, "completed")
  assert.equal(launched[0].env.VIBE_FILE_KEYRING_PATH, undefined, "the main account logs into the default store")
  assert.equal(
    launched[0].env.PYTHON_KEYRING_BACKEND,
    "vibe_file_keyring.FileKeyring",
    "the #841 fix applies to the main account too",
  )
})

test("onboardLogin with no account also targets the original store", async () => {
  const { launched, deps: d } = deps("NEW-LOGIN")
  const result = await onboardLogin(undefined, d)
  assert.equal(result, "completed")
  assert.equal(launched[0].env.VIBE_FILE_KEYRING_PATH, undefined)
})

test("onboardLogin timeout changes nothing and reports honestly", async () => {
  const { launched, deps: d } = deps(undefined) // the store never receives a login
  const result = await onboardLogin(namedAccount, d)
  assert.equal(result, "timeout")
  assert.equal(launched.length, 1, "the setup was still launched - only the wait timed out")
})

test("onboardLogin waits for a CHANGED store, not just any content", async () => {
  let reads = 0
  const d = {
    ...deps(undefined).deps,
    read: async () => (reads++ < 2 ? "EXISTING" : "NEW-LOGIN"),
  }
  const result = await onboardLogin(namedAccount, d)
  assert.equal(result, "completed", "the poll detects the store CHANGE")
})
