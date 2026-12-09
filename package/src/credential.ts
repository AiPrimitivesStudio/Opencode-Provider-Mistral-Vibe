// Credential-death telemetry shared by every surface (server setup, the TUI
// part, the GUI part). A "credential death" is an account whose credential
// Mistral rejected as needing re-authentication: the account's plan can no
// longer be billed, so the user must sign in again. Every helper is pure or
// dependency-injected (the same read/write pair pattern as update.ts), so the
// whole contract runs offline and deterministically.

/**
 * A recorded credential death for one account. Persists until the account's
 * next healthy probe calls clearDeath(). A type ALIAS (not an interface):
 * object-literal types carry the implicit index signature that makes the
 * per-account record assignable to the storage layer's Json constraint.
 */
export type CredentialDeathState = {
  /** The account id this death belongs to. */
  id: string
  /** The account's display name, for the toast. */
  name: string
  /** Epoch ms when the death was recorded. */
  at: number
  /** Epoch ms of the last toast (the fire-once gate), stamped per surface. */
  lastNotifiedAt?: number
}

/** Injectable persistence for the per-account death records plus time. */
export interface CredentialDeps {
  now?: () => number
  /** Load the death state recorded for an account, if any. */
  read?: (accountId: string) => Promise<CredentialDeathState | undefined>
  /** Persist (or clear, with undefined) the death state for an account. */
  write?: (accountId: string, state: CredentialDeathState | undefined) => Promise<void>
}

/** The marker auth failures carry when a re-login is required. */
const DEATH_MARKER = /reauthentication_required/

/**
 * The exact toast title a credential death shows (pinned by the surface tests
 * in unit.tui.test.mjs and unit.gui.test.mjs - never rewrap).
 */
export const credentialDeathTitle = (name: string): string =>
  `opencode-mistral-vibe: account "${name}" needs reauthentication`

/**
 * The exact toast message a credential death shows (pinned by the surface
 * tests in unit.tui.test.mjs and unit.gui.test.mjs - never rewrap).
 */
export const credentialDeathMessage = (name: string): string =>
  `The Vibe credential for account "${name}" is dead (Platform credential is reauthentication_required). ` +
  `Run /opencode-mistral-vibe:accounts login ${name} in OpenCode to sign in again, then reconnect "${name}" in /connect.`

/** True only when the failure is a credential death (a re-auth required error). */
export function isCredentialDeath(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error
  return typeof message === "string" && DEATH_MARKER.test(message)
}

/** The fire-once gate: a recorded death toasts exactly once, until cleared. */
export function shouldToastDeath(state: CredentialDeathState | undefined, now?: number): boolean {
  void now
  return state !== undefined && state.lastNotifiedAt === undefined
}

/** Stamp the toast gate after a surface showed its toast. Silent on failure. */
export async function markDeathNotified(deps: CredentialDeps, accountId: string): Promise<void> {
  const now = deps.now ?? Date.now
  const previous = await deps.read?.(accountId)
  if (previous === undefined) return
  try {
    await deps.write?.(accountId, { ...previous, lastNotifiedAt: now() })
  } catch {
    // silent: telemetry must never break the surface that hosts it
  }
}

/** Clear a death: the account's next healthy probe calls this. Silent on failure. */
export async function clearDeath(deps: CredentialDeps, accountId: string): Promise<void> {
  const previous = await deps.read?.(accountId)
  if (previous === undefined) return
  try {
    await deps.write?.(accountId, undefined)
  } catch {
    // silent: telemetry must never break the surface that hosts it
  }
}

/** Record a fresh death for an account (lastNotifiedAt starts undefined). */
export async function recordDeath(deps: CredentialDeps, accountId: string, name: string, now: number): Promise<void> {
  try {
    await deps.write?.(accountId, { id: accountId, name, at: now, lastNotifiedAt: undefined })
  } catch {
    // silent: telemetry must never break the surface that hosts it
  }
}
