import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { resolveConfig } from "../src/config.ts"

// The ONLY configuration surface is opencode.json plugin options
// ("plugins": [{ "package": ..., "options": {...} }]) resolved from
// context.options. Env vars are not supported: no overrides, no aliases,
// no compat shims (plan-config-and-notifications.md).

test("resolveConfig() applies the documented defaults", () => {
  const config = resolveConfig({})
  assert.equal(config.prewarm, true)
  assert.equal(config.autoInstall, true)
  assert.equal(config.updateCheck, true)
  assert.equal(config.python, undefined)
  assert.equal(config.vibePath, undefined)
  assert.equal(config.uv, undefined)
  assert.equal(config.basePython, undefined)
})

test("resolveConfig() honors explicit options over defaults", () => {
  const config = resolveConfig({
    python: "/custom/python",
    vibePath: "/custom/vibe",
    uv: "/custom/uv",
    basePython: "/custom/base-python",
    prewarm: false,
    autoInstall: false,
    updateCheck: false,
  })
  assert.equal(config.python, "/custom/python")
  assert.equal(config.vibePath, "/custom/vibe")
  assert.equal(config.uv, "/custom/uv")
  assert.equal(config.basePython, "/custom/base-python")
  assert.equal(config.prewarm, false)
  assert.equal(config.autoInstall, false)
  assert.equal(config.updateCheck, false)
})

test("resolveConfig() accepts missing input (setup may receive no options)", () => {
  assert.equal(resolveConfig(undefined).prewarm, true)
})

test("resolveConfig() rejects unknown option keys - no legacy aliases, no env shims", () => {
  // The removed env var names are NOT accepted as option aliases.
  assert.throws(
    () => resolveConfig({ OPENCODE_VIBE_PYTHON: "/x" }),
    (error) => error.issues?.some((issue) => issue.keys?.includes("OPENCODE_VIBE_PYTHON")),
  )
  assert.throws(() => resolveConfig({ bogus: true }))
})

test("resolveConfig() rejects wrong types", () => {
  assert.throws(() => resolveConfig({ prewarm: "yes" }))
  assert.throws(() => resolveConfig({ python: 3 }))
  assert.throws(() => resolveConfig({ autoInstall: "off" }))
})

test("resolveConfig() returns a frozen config", () => {
  const config = resolveConfig({})
  assert.equal(Object.isFrozen(config), true)
  assert.throws(() => {
    "use strict"
    config.prewarm = false
  })
})

test("config.ts never reads the environment - options and defaults are the only configuration path", () => {
  const source = readFileSync(fileURLToPath(new URL("../src/config.ts", import.meta.url)), "utf8")
  assert.equal(/process\.env/.test(source), false)
})

// --- accounts schema (multi-account, plan-multi-account.md T2) ---

test("resolveConfig() with no accounts yields the single default account (bit-for-bit today)", () => {
  const config = resolveConfig({})
  assert.equal(config.accounts.length, 1)
  const [account] = config.accounts
  assert.equal(account.name, "Mistral Vibe")
  assert.equal(account.id, "mistral-vibe")
  assert.equal(account.main, true)
  assert.equal(account.credentials, undefined, "the default account uses the ORIGINAL store - no derived file")
})

test("resolveConfig() derives ids and credential files from account names", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Mistral Vibe (Work)" }] })
  assert.equal(config.accounts.length, 2)
  const [main, work] = config.accounts
  assert.equal(main.id, "mistral-vibe")
  assert.equal(main.main, true)
  assert.equal(main.credentials, undefined)
  assert.equal(work.id, "mistral-vibe-alpha", "a slug already starting with mistral-vibe is not double-prefixed")
  assert.equal(work.main, false)
  assert.match(
    work.credentials,
    /[\\/]file_keyring\.mistral-vibe-alpha\.json$/,
    "credential file named by the slug, beside the original",
  )
  assert.ok(work.credentials.includes(".vibe"), "the credential file lives next to the original in ~/.vibe")
})

test("resolveConfig() prefixes short account names for the provider id", () => {
  const config = resolveConfig({ accounts: [{ name: "Alpha" }] })
  assert.equal(config.accounts[0].id, "mistral-vibe-alpha")
  assert.match(config.accounts[0].credentials, /file_keyring\.work\.json$/)
})

test("resolveConfig() rejects duplicate derived provider ids loudly", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Alpha" }, { name: "mistral vibe work" }] }),
    (error) => /mistral-vibe-alpha/.test(error.message),
  )
})

test("resolveConfig() rejects more than one main account loudly", () => {
  assert.throws(
    () =>
      resolveConfig({
        accounts: [
          { name: "A", main: true },
          { name: "B", main: true },
        ],
      }),
    (error) => /main/.test(error.message),
  )
})

test("resolveConfig() rejects an empty accounts list loudly", () => {
  assert.throws(() => resolveConfig({ accounts: [] }))
})

test("resolveConfig() rejects blank account names", () => {
  assert.throws(() => resolveConfig({ accounts: [{ name: "  " }] }))
})

// --- the derived mistral-vibe-auto provider (plan-auto-provider.md T2) ---

test("AUTO_PROVIDER_ID is the reserved derived provider id", async () => {
  const { AUTO_PROVIDER_ID } = await import("../src/config.ts")
  assert.equal(AUTO_PROVIDER_ID, "mistral-vibe-auto")
})

test("the auto provider is absent with 0 accounts (the default single account)", () => {
  const config = resolveConfig({})
  assert.equal(config.accounts.length, 1)
  assert.equal(config.auto, undefined)
})

test("the auto provider is absent with exactly 1 account", () => {
  const config = resolveConfig({ accounts: [{ name: "Alpha" }] })
  assert.equal(config.accounts.length, 1)
  assert.equal(config.auto, undefined)
})

test("the auto provider appears with 2 accounts, named Mistral Vibe Auto", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }] })
  assert.deepEqual(config.auto, { id: "mistral-vibe-auto", name: "Mistral Vibe Auto" })
  assert.equal(Object.isFrozen(config.auto), true)
})

test("the auto provider stays present with 3 accounts", () => {
  const config = resolveConfig({
    accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }, { name: "Beta" }],
  })
  assert.deepEqual(config.auto, { id: "mistral-vibe-auto", name: "Mistral Vibe Auto" })
})

test("an account named Auto is rejected: its slug derives the reserved auto id", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Auto" }] }),
    (error) => /mistral-vibe-auto/.test(error.message) && /reserved/.test(error.message),
  )
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Auto" }] }),
    (error) => /mistral-vibe-auto/.test(error.message),
  )
})

test("an account literally named mistral-vibe-auto is rejected too", () => {
  assert.throws(
    () => resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "mistral-vibe-auto" }] }),
    (error) => /mistral-vibe-auto/.test(error.message),
  )
})

test("the resolved config stays frozen with the auto provider present", () => {
  const config = resolveConfig({ accounts: [{ name: "Mistral Vibe", main: true }, { name: "Alpha" }] })
  assert.equal(Object.isFrozen(config), true)
  assert.throws(() => {
    "use strict"
    config.auto = undefined
  })
  assert.throws(() => {
    "use strict"
    config.accounts.push({ name: "sneaky" })
  })
})
