import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"

// New-version telemetry, shared by every surface (server setup, the TUI
// part, the GUI part). All gates are surface-agnostic and every dependency
// is injectable, so the whole contract is testable offline:
// - the registry is hit at most once per 24h per surface;
// - a version is reported only when strictly newer (local semver compare);
// - every failure is SILENT: this is telemetry, never an error surface -
//   a failed check must never look like one, and must never slow or break
//   plugin startup;
// - the notify gate opens at most once per 30 days while an update stays
//   available; each surface stamps its own durable store when it toasts.
// The 'updateCheck' option (opencode.json plugin options) disables all of it.

export const DAY_MS = 24 * 60 * 60 * 1000
export const NOTIFY_MS = 30 * DAY_MS
export const REGISTRY_URL = "https://registry.npmjs.org/@aiprimitivesstudio%2Fopencode-mistral-vibe"

export interface UpdateState {
  /** The latest version when it is strictly newer than ours. */
  available?: string
  /** Epoch ms of the last registry request (the 24h gate). */
  lastCheck: number
  /** Epoch ms of the last toast (the 30-day gate); stamped per surface. */
  lastNotifiedAt?: number
}

export interface UpdateDeps {
  now?: () => number
  /** Returns dist-tags.latest, or resolves undefined/rejects on failure. */
  fetchLatest?: () => Promise<string | undefined>
  /** Load this surface's persisted state. */
  read?: () => Promise<UpdateState | undefined>
  /** Persist this surface's state. */
  write?: (state: UpdateState) => Promise<void>
}

/** The version of this plugin package (stamped from the release tag at publish). */
export function pluginVersion(): string {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as {
    version: string
  }
  return pkg.version
}

/** `latest` when it is strictly newer than `current`, else undefined. */
export function newerVersion(current: string, latest: string): string | undefined {
  const parse = (value: string) =>
    /^\d+\.\d+\.\d+$/.test(value) ? (value.split(".").map(Number) as [number, number, number]) : undefined
  const a = parse(current)
  const b = parse(latest)
  if (!a || !b) return undefined
  for (let index = 0; index < 3; index++) {
    if (b[index]! > a[index]!) return latest
    if (b[index]! < a[index]!) return undefined
  }
  return undefined
}

/** The production registry fetch: dist-tags.latest with a 5s timeout. */
async function fetchDistTagsLatest(): Promise<string | undefined> {
  const response = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) return undefined
  const body = (await response.json()) as { "dist-tags"?: { latest?: string } }
  return body["dist-tags"]?.latest
}

// Test seam (mirrors runtime.ts _setProbedVersion): substitute the registry
// fetch so the whole suite stays offline. `undefined` restores production.
let fetcher: () => Promise<string | undefined> = fetchDistTagsLatest
export function _setLatestFetcher(substitute: (() => Promise<string | undefined>) | undefined) {
  fetcher = substitute ?? fetchDistTagsLatest
}

/**
 * The on-demand version report (the /opencode-mistral-vibe:version command):
 * installed vs latest plus the upgrade command. Deliberately outside every
 * gate - the user asked - and honest about an unreachable registry without
 * dressing it up as an error.
 */
export async function versionReport(current: string = pluginVersion()): Promise<string> {
  let latest: string | undefined
  try {
    latest = await fetcher()
  } catch {
    latest = undefined
  }
  const lines = [`Installed opencode-mistral-vibe: ${current}`]
  if (latest === undefined) {
    lines.push("Latest on npm: unknown (the registry could not be reached)")
    return lines.join("\n")
  }
  lines.push(`Latest on npm: ${latest}`)
  const available = newerVersion(current, latest)
  if (available) {
    lines.push(
      `An update is available: take it with opencode plugin update (a pinned install changes only when you edit the install spec)`,
    )
    lines.push("Or switch to the rolling latest: opencode plugin add @aiprimitivesstudio/opencode-mistral-vibe@latest")
  } else lines.push("You are up to date.")
  return lines.join("\n")
}

/**
 * Run the gated update check. Never throws: the gates decide whether a
 * registry request happens at all, and every failure path resolves with
 * the state as-is (telemetry, not an error).
 */
export async function checkUpdate(current: string, updateCheck: boolean, deps: UpdateDeps = {}): Promise<UpdateState> {
  const now = deps.now ?? Date.now
  const fetchLatest = deps.fetchLatest ?? fetcher
  const previous = (await deps.read?.()) ?? { lastCheck: 0 }
  if (!updateCheck) return previous
  if (now() - previous.lastCheck < DAY_MS) return previous
  let latest: string | undefined
  try {
    latest = await fetchLatest()
  } catch {
    latest = undefined // silent: a failed check is not an error surface
  }
  const next: UpdateState = {
    ...previous,
    lastCheck: now(),
    available: latest === undefined ? undefined : newerVersion(current, latest),
  }
  try {
    await deps.write?.(next)
  } catch {
    // silent: telemetry must never break the surface that hosts it
  }
  return next
}

/** Whether the 30-day notify gate is open for an available update. */
export function shouldNotify(update: UpdateState, now: number): boolean {
  if (!update.available) return false
  return update.lastNotifiedAt === undefined || now - update.lastNotifiedAt >= NOTIFY_MS
}

/** Stamp the notify gate after a surface showed its toast. */
export async function markNotified(deps: UpdateDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now
  const previous = (await deps.read?.()) ?? { lastCheck: 0 }
  try {
    await deps.write?.({ ...previous, lastNotifiedAt: now() })
  } catch {
    // silent: telemetry
  }
}

/** Convenience for surfaces with a ResolvedConfig: the check gated by option. */
export function checkForUpdates(config: ResolvedConfig, deps: UpdateDeps = {}): Promise<UpdateState> {
  return checkUpdate(pluginVersion(), config.updateCheck, deps)
}
