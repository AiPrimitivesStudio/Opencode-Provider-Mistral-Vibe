import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

const { discoverAccounts } = await import("./helpers.mjs")

// The isolated e2e needs two accounts that can actually authenticate. It used
// to hardcode the maintainer's names ("Mistral Vibe", "Alpha"), which meant the
// suite could only ever pass on one machine - and hung for two minutes on any
// other instead of saying why. Discovery reads the stores the machine has.

const home = () => mkdtempSync(join(tmpdir(), "vibe-accounts-"))
const store = (root, slug, inner) => {
  mkdirSync(join(root, ".vibe"), { recursive: true })
  writeFileSync(join(root, ".vibe", `file_keyring.${slug}.json`), JSON.stringify(inner), "utf8")
}
const withTokens = { "ai.mistral.vibe.oidc": { "cli-oidc:v1:tokens": { access: "a", refresh: "r" } } }
const withoutTokens = { "ai.mistral.vibe.oidc": { "cli-oidc:v1:key": "k" } }

test("discoverAccounts returns the named stores that carry OIDC tokens, as slugs", () => {
  const root = home()
  try {
    store(root, "alpha", withTokens)
    store(root, "beta", withTokens)
    const found = discoverAccounts({ home: root })
    assert.equal(found.ready, true)
    assert.equal(found.skip, undefined)
    assert.deepEqual(
      found.accounts.map((account) => account.name),
      ["alpha", "beta"],
      "the slug IS the config name: accountSlug(slug) is the identity the plugin derives",
    )
    assert.deepEqual(
      found.accounts.map((account) => account.slug),
      ["alpha", "beta"],
      "the slug is the model namespace the e2e asserts against",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("discoverAccounts ignores a store without tokens, a broken store and the original store", () => {
  const root = home()
  try {
    store(root, "alpha", withTokens)
    store(root, "keyless", withoutTokens)
    mkdirSync(join(root, ".vibe"), { recursive: true })
    writeFileSync(join(root, ".vibe", "file_keyring.broken.json"), "{ not json", "utf8")
    writeFileSync(join(root, ".vibe", "file_keyring.json"), JSON.stringify(withTokens), "utf8")
    const found = discoverAccounts({ home: root })
    assert.deepEqual(
      found.accounts.map((account) => account.slug),
      ["alpha"],
      "only token-bearing named stores are accounts; the original store is never one",
    )
    assert.equal(found.ready, false)
    assert.match(found.skip, /1\b/, "the skip states how many usable stores were found")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("discoverAccounts states the real cause when the machine has no account stores", () => {
  const root = home()
  try {
    const found = discoverAccounts({ home: root })
    assert.equal(found.ready, false)
    assert.deepEqual(found.accounts, [])
    assert.ok(found.skip.includes(join(root, ".vibe")), `the skip names the directory it searched, got: ${found.skip}`)
    assert.match(found.skip, /file_keyring\.<slug>\.json/, "the skip names the expected store shape")
    assert.ok(!existsSync(join(root, ".vibe")), "discovery never creates the directory")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("discoverAccounts keeps the selection deterministic and bounded", () => {
  const root = home()
  try {
    for (const slug of ["delta", "bravo", "alpha", "charlie"]) store(root, slug, withTokens)
    const found = discoverAccounts({ home: root })
    assert.deepEqual(
      found.accounts.map((account) => account.slug),
      ["alpha", "bravo"],
      "sorted by slug, capped at the two accounts the e2e configures",
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
