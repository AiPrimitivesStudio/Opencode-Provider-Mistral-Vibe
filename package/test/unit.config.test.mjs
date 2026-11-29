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
