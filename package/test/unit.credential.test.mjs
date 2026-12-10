import assert from "node:assert/strict"
import { test } from "node:test"
import { isCredentialDeath, shouldToastDeath, markDeathNotified, clearDeath, recordDeath } from "../src/credential.ts"

// Surface-agnostic credential-death helpers: the death detector, the
// fire-once-per-death toast gate and the per-account state record/clear/
// stamp trio. All dependencies are injectable (a read/write pair like
// update.ts's UpdateDeps), so every case runs offline and deterministically
// (no wall clock, no network).

const death = (over = {}) => ({ id: "acc-1", name: "Main", at: 1_000, lastNotifiedAt: undefined, ...over })

function deps(over = {}) {
  const calls = { writes: [] }
  const store = new Map()
  return {
    calls,
    store,
    deps: {
      now: () => 5_000,
      read: async (accountId) => store.get(accountId),
      write: async (accountId, state) => {
        calls.writes.push({ accountId, state })
        if (state === undefined) store.delete(accountId)
        else store.set(accountId, state)
      },
      ...over,
    },
  }
}

test("isCredentialDeath: true for an Error carrying the marker", () => {
  assert.equal(isCredentialDeath(new Error("reauthentication_required: token expired")), true)
})

test("isCredentialDeath: true for a plain string carrying the marker", () => {
  assert.equal(isCredentialDeath("reauthentication_required"), true)
})

test("isCredentialDeath: false for anything else", () => {
  assert.equal(isCredentialDeath(new Error("quota exceeded")), false, "an Error without the marker")
  assert.equal(isCredentialDeath(undefined), false, "undefined")
  assert.equal(isCredentialDeath("quota exceeded"), false, "a plain string without the marker")
  assert.equal(isCredentialDeath(null), false, "null")
  assert.equal(isCredentialDeath(42), false, "a number")
  assert.equal(isCredentialDeath({ message: "reauthentication_required" }), false, "not an Error or string")
})

test("shouldToastDeath: a recorded death with no stamp notifies", () => {
  assert.equal(shouldToastDeath(death(), 9_999), true, "never notified -> toast")
})

test("shouldToastDeath: a stamped death stays silent", () => {
  assert.equal(shouldToastDeath(death({ lastNotifiedAt: 2_000 }), 9_999), false, "already toasted -> silent")
})

test("shouldToastDeath: no death recorded never notifies", () => {
  assert.equal(shouldToastDeath(undefined, 9_999), false)
})

test("recordDeath writes the fresh entry for the account", async () => {
  const { calls, deps: d } = deps()
  await recordDeath(d, "acc-1", "Main", 1_000)
  assert.equal(calls.writes.length, 1)
  assert.equal(calls.writes[0].accountId, "acc-1")
  assert.deepEqual(calls.writes[0].state, { id: "acc-1", name: "Main", at: 1_000, lastNotifiedAt: undefined })
})

test("markDeathNotified stamps lastNotifiedAt on the existing entry", async () => {
  const { calls, store, deps: d } = deps()
  await recordDeath(d, "acc-1", "Main", 1_000)
  await markDeathNotified(d, "acc-1")
  assert.equal(calls.writes.length, 2)
  assert.equal(calls.writes[1].accountId, "acc-1")
  assert.equal(calls.writes[1].state.lastNotifiedAt, 5_000, "stamped from deps.now")
  assert.equal(calls.writes[1].state.at, 1_000, "the rest of the entry is preserved")
  assert.equal(shouldToastDeath(store.get("acc-1"), 9_999), false, "the gate closes after the stamp")
})

test("markDeathNotified on an unknown account is a no-op that does not fabricate an entry", async () => {
  const { calls, deps: d } = deps({ read: async () => undefined })
  await markDeathNotified(d, "acc-1")
  assert.equal(calls.writes.length, 0, "nothing to stamp, nothing written")
})

test("markDeathNotified survives a failing write without throwing", async () => {
  const { deps: d } = deps({ write: () => Promise.reject(new Error("disk full")) })
  await assert.doesNotReject(() => markDeathNotified(d, "acc-1"))
})

test("clearDeath removes the entry (the account recovered)", async () => {
  const { calls, store, deps: d } = deps()
  await recordDeath(d, "acc-1", "Main", 1_000)
  await clearDeath(d, "acc-1")
  assert.equal(calls.writes.length, 2)
  assert.equal(calls.writes[1].accountId, "acc-1")
  assert.equal(calls.writes[1].state, undefined, "the entry is cleared, not just stamped")
  assert.equal(store.get("acc-1"), undefined)
  assert.equal(shouldToastDeath(store.get("acc-1"), 9_999), false, "a cleared death never toasts")
})

test("clearDeath on an unknown account is a no-op", async () => {
  const { calls, deps: d } = deps({ read: async () => undefined, write: async () => {} })
  await assert.doesNotReject(() => clearDeath(d, "acc-1"))
  assert.equal(calls.writes.length, 0)
})
