import assert from "node:assert/strict"
import { test } from "node:test"
import { harvestLogin, originalStorePath } from "../src/accounts.ts"

// The plugin-automated harvest (the "dance" the user never does by hand):
// backup-by-COPY -> wait for the user's vibe --setup to land in the default
// store -> harvest to the account's file_keyring.<slug>.json -> restore the
// original. NEVER destructive: every terminating path (success, timeout,
// abort, failure) leaves the original byte-identical and the backup removed.

const account = {
  name: "Alpha",
  id: "mistral-vibe-alpha",
  main: false,
  credentials: "C:/tmp/file_keyring.alpha.json",
}
const ORIGINAL = originalStorePath()
const BACKUP = `${ORIGINAL}.harvest-backup`

function fakeFs(files = new Map(), log = []) {
  return {
    log,
    deps: {
      pollMs: 1,
      timeoutMs: 60,
      read: async (path) => {
        log.push(`read ${path}`)
        return files.get(path)
      },
      copy: async (from, to) => {
        log.push(`copy ${from} -> ${to}`)
        files.set(to, files.get(from))
      },
      remove: async (path) => {
        log.push(`remove ${path}`)
        files.delete(path)
      },
    },
    files,
  }
}

// A login "arrives" during the first sleep: the store content changes.

test("harvest: backs up, harvests the new login, restores the original, removes the backup", async () => {
  const fs = fakeFs(new Map([[ORIGINAL, "OLD"]]))
  let polls = 0
  const deps = {
    ...fs.deps,
    sleep: async () => {
      if (polls++ === 0) fs.files.set(ORIGINAL, "NEW")
    },
  }
  const result = await harvestLogin(account, deps)
  assert.equal(result, "harvested")
  assert.equal(fs.files.get(account.credentials), "NEW", "the account's store received the new login")
  assert.equal(fs.files.get(ORIGINAL), "OLD", "the original login is restored byte-identical")
  assert.equal(fs.files.has(BACKUP), false, "the backup is removed after the restore")
  assert.ok(fs.log.includes(`copy ${ORIGINAL} -> ${BACKUP}`), "the backup is a COPY, never a move")
})

test("harvest timeout: the original is untouched and the account file is not created", async () => {
  const fs = fakeFs(new Map([[ORIGINAL, "OLD"]]))
  const deps = { ...fs.deps, sleep: async () => {} }
  const result = await harvestLogin(account, deps)
  assert.equal(result, "timeout")
  assert.equal(fs.files.get(ORIGINAL), "OLD")
  assert.equal(fs.files.has(account.credentials), false)
  assert.equal(fs.files.has(BACKUP), false)
})

test("harvest with no existing login: the new login becomes both the account file and the original", async () => {
  const fs = fakeFs(new Map())
  let polls = 0
  const deps = {
    ...fs.deps,
    sleep: async () => {
      if (polls++ === 0) fs.files.set(ORIGINAL, "NEW")
    },
  }
  const result = await harvestLogin(account, deps)
  assert.equal(result, "harvested")
  assert.equal(fs.files.get(account.credentials), "NEW")
  assert.equal(fs.files.get(ORIGINAL), "NEW", "no backup existed, so the login stays as the original store")
  assert.equal(fs.files.has(BACKUP), false)
})

test("harvest abort mid-wait: the original is restored", async () => {
  const fs = fakeFs(new Map([[ORIGINAL, "OLD"]]))
  const controller = new AbortController()
  let polls = 0
  const deps = {
    ...fs.deps,
    sleep: async () => {
      if (polls++ === 1) controller.abort()
    },
  }
  const result = await harvestLogin(account, { ...deps, signal: controller.signal })
  assert.equal(result, "aborted")
  assert.equal(fs.files.get(ORIGINAL), "OLD")
  assert.equal(fs.files.has(BACKUP), false)
  assert.equal(fs.files.has(account.credentials), false)
})

test("harvest failure mid-flight: the original is restored before rethrowing", async () => {
  const fs = fakeFs(new Map([[ORIGINAL, "OLD"]]))
  const deps = {
    ...fs.deps,
    copy: async (from, to) => {
      if (to === account.credentials) throw new Error("disk full")
      fs.files.set(to, fs.files.get(from))
    },
    sleep: async () => {
      fs.files.set(ORIGINAL, "NEW")
    },
  }
  await assert.rejects(harvestLogin(account, deps), /disk full/)
  assert.equal(fs.files.get(ORIGINAL), "OLD", "never destructive: the original is restored")
  assert.equal(fs.files.has(BACKUP), false)
})

test("harvest ignores a login identical to the backed-up one (same account re-login)", async () => {
  const fs = fakeFs(new Map([[ORIGINAL, "SAME"]]))
  const deps = { ...fs.deps, sleep: async () => {} }
  const result = await harvestLogin(account, deps)
  assert.equal(result, "timeout", "identical content is not a new login")
})
