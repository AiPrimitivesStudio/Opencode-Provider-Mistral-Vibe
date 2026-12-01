import { copyFile, readFile, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Account } from "./config.js"

// The plugin-automated account harvest - the onboarding "dance" the user
// never does by hand (plan-multi-account.md T6):
//   1. back up the current original store BY COPY (never a move),
//   2. prompt the user to run `vibe --setup` and sign in as the other
//      account (the caller names the exact command),
//   3. watch the original store for the NEW credential landing,
//   4. harvest it to the account's own `~/.vibe/file_keyring.<slug>.json`,
//   5. restore the original and remove the backup.
// NEVER DESTRUCTIVE: every terminating path - success, timeout, abort,
// failure - restores the original and leaves no backup behind. All
// filesystem/time operations are injectable, so the machine is testable
// offline and deterministically.

/** The original (default) Vibe credential store - the main account's login. */
export const originalStorePath = () => join(homedir(), ".vibe", "file_keyring.json")

const backupStorePath = () => `${originalStorePath()}.harvest-backup`

export interface HarvestDeps {
  /** Epoch clock for the wait deadline. Default: Date.now. */
  now?: () => number
  /** Poll interval in ms. Default: 2000. */
  pollMs?: number
  /** How long to wait for the login. Default: 10 minutes. */
  timeoutMs?: number
  /** Cancellation; aborting mid-wait restores the original. */
  signal?: AbortSignal
  /** Sleep between polls (injected for tests). */
  sleep?: (ms: number) => Promise<void>
  /** Read a file's content, or undefined when absent (injected for tests). */
  read?: (path: string) => Promise<string | undefined>
  /** Copy a file (injected for tests). */
  copy?: (from: string, to: string) => Promise<void>
  /** Remove a file (injected for tests). */
  remove?: (path: string) => Promise<void>
}

export type HarvestResult = "harvested" | "timeout" | "aborted"

const readOptional = async (path: string) =>
  await readFile(path, "utf8").then(
    (content) => content,
    () => undefined,
  )

const sleepDefault = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Test seam (mirrors runtime.ts _setProbedVersion / update.ts
// _setLatestFetcher): substitute the harvest's filesystem and time so the
// guided onboarding is testable offline. `undefined` restores production.
let overrideDeps: HarvestDeps | undefined
export function _setHarvestDeps(deps: HarvestDeps | undefined) {
  overrideDeps = deps
}

/**
 * Run the harvest for a NAMED account (credentials path from the config).
 * Resolves "harvested" once the account's store holds the new login and the
 * original is restored; "timeout"/"aborted" leave both untouched. Throws
 * only after restoring the original.
 */
export async function harvestLogin(account: Account, deps: HarvestDeps = {}): Promise<HarvestResult> {
  if (account.credentials === undefined)
    throw new Error("The main account does not need a harvest - it IS the original login.")
  const original = originalStorePath()
  const backup = backupStorePath()
  const target = account.credentials
  const now = (overrideDeps ?? deps).now ?? Date.now
  const pollMs = (overrideDeps ?? deps).pollMs ?? 2000
  const deadline = now() + ((overrideDeps ?? deps).timeoutMs ?? 600_000)
  const sleep = (overrideDeps ?? deps).sleep ?? sleepDefault
  const read = (overrideDeps ?? deps).read ?? readOptional
  const copy = (overrideDeps ?? deps).copy ?? ((from, to) => copyFile(from, to))
  const remove = (overrideDeps ?? deps).remove ?? ((path) => rm(path, { force: true }))
  const signal = (overrideDeps ?? deps).signal ?? deps.signal

  const before = await read(original)
  const backedUp = before !== undefined
  if (backedUp) await copy(original, backup)
  const restore = async () => {
    if (!backedUp) return
    await copy(backup, original)
    await remove(backup)
  }
  try {
    while (now() < deadline) {
      await sleep(pollMs)
      if (signal?.aborted) {
        await restore()
        return "aborted"
      }
      const current = await read(original)
      if (current !== undefined && current !== before) {
        await copy(original, target)
        await restore()
        return "harvested"
      }
    }
    await restore()
    return "timeout"
  } catch (error) {
    // Never destructive: the original comes back before the failure escapes.
    await restore()
    throw error
  }
}
