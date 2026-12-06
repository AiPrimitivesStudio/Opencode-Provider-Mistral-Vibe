import { spawn } from "node:child_process"
import { access } from "node:fs/promises"
import { homedir, platform as osPlatform } from "node:os"
import { dirname, join, resolve } from "node:path"
import { validateNewAccountName } from "./config.js"
import type { AccountDraft } from "./config.js"
import { originalStorePath } from "./accounts.js"

// The config-ux command core: a PURE module behind the /opencode-mistral-vibe:accounts
// and /opencode-mistral-vibe:config commands (plan-config-ux-02-execution.md T1,
// citing D1/D2/D3 and A3). Mirrors src/report.ts: offline, injectable deps, never
// thrown - the validation returns { ok: false, cause } with the REAL cause and the
// async rejects carry theirs, so the command wiring steers it inline (never-mask).
// The module is steer-only: it NEVER writes a config file and NEVER deletes a
// credential store - the agent performs the surgical comment-preserving edit (and
// any explicitly confirmed deletion) under opencode's permission machinery.

export type { AccountDraft } from "./config.js"

/** The accounts argument, parsed: the three D1 verbs or the usage request. */
export type ParsedAccountsArg =
  | { verb: "add"; name: string }
  | { verb: "remove"; name: string; deleteCredentials: boolean }
  | { verb: "rename"; oldName: string; newName: string }
  | { verb: "usage" }

/**
 * Parse the accounts command's argument (the text after the command name):
 * trim, the verb token, the --delete-credentials flag for remove, the two
 * names for rename (exactly two, else usage). Bare or unknown input asks for
 * usage - the wiring steers the usage message listing all three verbs plus
 * the configured accounts (the login-command pattern, index.ts lines
 * 403-414). accounts is the configured view, passed for call-site symmetry
 * with that pattern; parsing stays purely syntactic - the semantic
 * validation lives in validateNewAccountName/validateRename.
 */
export function parseAccountsArg(
  text: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- D2 surface: the configured view arrives with the text; parsing is syntactic
  accounts: readonly { name: string; id: string }[],
): ParsedAccountsArg {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { verb: "usage" }
  const [verb, ...rest] = trimmed.split(/\s+/)
  if (verb === "add") {
    if (rest.length !== 1) return { verb: "usage" }
    return { verb: "add", name: rest[0] }
  }
  if (verb === "remove") {
    const deleteCredentials = rest.includes("--delete-credentials")
    const names = rest.filter((token) => token !== "--delete-credentials")
    if (names.length !== 1) return { verb: "usage" }
    return { verb: "remove", name: names[0], deleteCredentials }
  }
  if (verb === "rename") {
    if (rest.length !== 2) return { verb: "usage" }
    return { verb: "rename", oldName: rest[0], newName: rest[1] }
  }
  return { verb: "usage" }
}

// The exact D3 text (phase-1, block D3): byte-exact, never rewrapped.
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

const OPENCODE_CONFIG_CAVEAT =
  "Caveat: if the OpenCode server was launched with OPENCODE_CONFIG pointing at a custom file, that custom file - not this one - may be the active config; you can open the active one yourself."

/**
 * Build the ONE add instruction (D3 (1)): the exact JSON fragment to append
 * to the accounts array of the plugin options, the surgical
 * comment-preserving edit instruction, the pinned reload/restart wording and
 * the login chain. An ALREADY configured name (matched case-insensitively,
 * the index.ts lines 408-410 pattern) is the D3 (2) idempotent path: no edit
 * instruction - the steer says the account is already configured and points
 * at the guided login.
 */
export function buildAddInstruction(draft: AccountDraft, existingNames: readonly string[]): string {
  if (existingNames.some((name) => name.toLowerCase() === draft.name.toLowerCase()))
    return `The account "${draft.name}" is already configured (names match case-insensitively) - there is nothing to add. Run /opencode-mistral-vibe:login ${draft.name} to enter the guided login for it.`
  return [
    `To add the Vibe account "${draft.name}", edit the OpenCode config file surgically: add \`{ "name": "${draft.name}" }\` to the \`accounts\` array of the opencode-mistral-vibe plugin options - create the \`accounts\` array if the plugin options block has none, append to it otherwise, and preserve every comment (the file is JSONC; change nothing else).`,
    `Currently configured accounts: ${existingNames.length > 0 ? existingNames.join(", ") : "none"}.`,
    RELOAD_RESTART,
    `After the reload, run /opencode-mistral-vibe:login ${draft.name} to enter the guided login for the new account.`,
  ].join("\n\n")
}

/**
 * Build the ONE remove instruction (D3 (3)): the exact fragment to remove,
 * the credential store path named and KEPT by default; with
 * --delete-credentials the agent-side deletion instruction, only after the
 * user's explicit confirmation with opencode's permission machinery as the
 * backstop - the plugin itself never deletes credential stores. The main
 * account's store is the ORIGINAL one (accounts.ts originalStorePath).
 */
export function buildRemoveInstruction(
  name: string,
  account: AccountDraft,
  opts: { deleteCredentials: boolean },
): string {
  const store = account.credentials ?? originalStorePath()
  const isMain = account.credentials === undefined
  const lines = [
    `To remove the Vibe account "${name}", edit the OpenCode config file surgically: remove the \`{ "name": "${name}" }\` entry from the \`accounts\` array of the opencode-mistral-vibe plugin options (preserve every comment - the file is JSONC; the array must keep at least one account).`,
    isMain
      ? `"${name}" is the main account: its login lives in the ORIGINAL credential store at ${store}. The store is KEPT - this edit removes only the config entry.`
      : `The account's credential store at ${store} is KEPT - nothing is deleted by this edit.`,
    `After the reload, the provider disappears from /connect. The stored model catalog of the removed provider (keyed catalog:${account.id}) is left in place - scoped and harmless.`,
  ]
  if (opts.deleteCredentials)
    lines.push(
      `The user asked to delete the credentials too: delete the file at ${store} yourself, but only after the user explicitly confirms it in this session - opencode's permission machinery is the backstop, and the plugin never deletes credential stores${isMain ? " (and this is the ORIGINAL store the vibe CLI itself uses - make sure the user understands that)" : ""}.`,
    )
  return lines.join("\n\n")
}

/**
 * Build the ONE rename instruction (D3 (4)). Named account: the config edit
 * AND the store-file rename with the exact old and new paths, both provider
 * ids named, the reload/restart wording. Main account: config-only, with the
 * store-untouched note (the original store follows the main account
 * regardless of name - accounts.ts originalStorePath).
 */
export function buildRenameInstruction(
  oldName: string,
  newName: string,
  account: AccountDraft,
  draft: AccountDraft,
): string {
  const configEdit = `edit the OpenCode config file surgically: in the \`accounts\` array of the opencode-mistral-vibe plugin options, change \`{ "name": "${oldName}" }\` to \`{ "name": "${newName}" }\` (preserve every comment - the file is JSONC)`
  const ids = `The provider id changes with the name: ${account.id} becomes ${draft.id} - reconnect the account under its new name in /connect after the reload.`
  if (account.credentials === undefined)
    return [
      `To rename the Vibe account "${oldName}" to "${newName}", ${configEdit}.`,
      `"${oldName}" is the main account: its login lives in the ORIGINAL credential store at ${originalStorePath()}, which stays untouched - do not rename, move or delete it; a main-account rename is a config edit only.`,
      ids,
      RELOAD_RESTART,
    ].join("\n\n")
  return [
    `To rename the Vibe account "${oldName}" to "${newName}", do both of these:`,
    `1. ${configEdit}.`,
    `2. Rename the account's credential store file from ${account.credentials} to ${draft.credentials} - a plain file rename (move the file, change nothing inside it); this preserves the login.`,
    ids,
    RELOAD_RESTART,
  ].join("\n\n")
}

/**
 * Build the config-open steer (D3 (5)): the exact path opened, or the real
 * failure cause inline, always with the OPENCODE_CONFIG caveat (a custom
 * OPENCODE_CONFIG file may be the active one and can be opened itself).
 */
export function buildConfigOpenSteer(path: string | undefined, opened: boolean, cause?: string): string {
  if (path === undefined)
    return `Could not find an OpenCode config file: ${cause ?? "no opencode.json or opencode.jsonc was found in the project directory tree (each directory checked directly and inside its .opencode folder, walking up) or in the global config directory"}. You can create one, or set OPENCODE_CONFIG to point at the active file and open that one.`
  if (opened) return `Opened the OpenCode config file with the OS default app: ${path}. ${OPENCODE_CONFIG_CAVEAT}`
  return `Found the OpenCode config file at ${path} but could not open it with the OS default app: ${cause ?? "the error was not reported"}. You can open that file yourself. ${OPENCODE_CONFIG_CAVEAT}`
}

/**
 * Validate a rename: the old name resolves case-insensitively (or by
 * provider id, the login-command matching at index.ts lines 408-410), the
 * new name passes validateNewAccountName against the OTHER accounts, and the
 * main-account exception surfaces as the draft's credentials === undefined
 * (the original store follows the main account regardless of name).
 */
export function validateRename(
  oldName: string,
  newName: string,
  accounts: readonly AccountDraft[],
): { ok: true; account: AccountDraft; draft: AccountDraft } | { ok: false; cause: string } {
  const wanted = oldName.trim()
  const index = accounts.findIndex((entry) => entry.name.toLowerCase() === wanted.toLowerCase() || entry.id === wanted)
  if (index === -1) {
    const names = accounts.map((entry) => entry.name).join(", ")
    return {
      ok: false,
      cause: `Unknown account "${wanted}". Configured accounts: ${names.length > 0 ? names : "none"}.`,
    }
  }
  const account = accounts[index]
  const trimmedNew = newName.trim()
  if (trimmedNew.toLowerCase() === account.name.toLowerCase())
    return {
      ok: false,
      cause: `The new name "${trimmedNew}" is the same as the current name "${account.name}" (names match case-insensitively) - there is nothing to rename.`,
    }
  const others = accounts.filter((_, position) => position !== index)
  const validated = validateNewAccountName(trimmedNew, others)
  if (!validated.ok) return validated
  return {
    ok: true,
    account,
    draft: {
      name: validated.draft.name,
      id: validated.draft.id,
      credentials: account.credentials === undefined ? undefined : validated.draft.credentials,
    },
  }
}

/** Injectable reads for the discovery and the opener; every field falls back to its production default. */
export interface ConfigUxDeps {
  /** The child-process spawn (injected for tests). Default: the node:child_process spawn. */
  spawn?: typeof spawn
  /** Existence probe (injected for tests). Default: node:fs/promises access - ENOENT maps to false, other errors propagate. */
  exists?: (path: string) => boolean | Promise<boolean>
  /** The platform (injected for tests). Default: the node:os platform(). */
  platform?: () => NodeJS.Platform
}

// Test seam (the _set* pattern, mirroring report.ts): substitute the spawn,
// the existence probe and the platform so the suite stays offline.
// `undefined` restores the production defaults.
let seam: ConfigUxDeps | undefined
export function _setConfigUxDeps(deps: ConfigUxDeps | undefined): void {
  seam = deps
}

const existsDefault = async (path: string): Promise<boolean> => {
  try {
    await access(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false
    throw error
  }
}

/** The config file names, in preference order (v2.4.2 discovery.ts has NO config.json candidate - that is v1-only). */
const CONFIG_FILE_NAMES = ["opencode.json", "opencode.jsonc"] as const

/**
 * Discover the active opencode config file with the v2.4.2-accurate heuristic:
 * walk up from startDir checking opencode.json/opencode.jsonc directly and
 * inside .opencode per directory (the direct file wins over the .opencode
 * file in the same directory), then the global config dir candidates
 * (~/.config/opencode), NO config.json candidate, else undefined. A real
 * probe error (anything but ENOENT) propagates so the wiring can steer the
 * real cause.
 */
export async function discoverConfigFile(startDir: string, deps?: ConfigUxDeps): Promise<string | undefined> {
  const exists = deps?.exists ?? seam?.exists ?? existsDefault
  let dir = resolve(startDir)
  for (;;) {
    for (const name of CONFIG_FILE_NAMES) {
      const candidate = join(dir, name)
      if (await exists(candidate)) return candidate
    }
    for (const name of CONFIG_FILE_NAMES) {
      const candidate = join(dir, ".opencode", name)
      if (await exists(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const name of CONFIG_FILE_NAMES) {
    const candidate = join(homedir(), ".config", "opencode", name)
    if (await exists(candidate)) return candidate
  }
  return undefined
}

/**
 * Open a file with the OS default app (the A3 opener matrix): win32
 * `cmd /c start "" <path>` (start is a cmd builtin, so cmd is required),
 * darwin `open`, linux `xdg-open`; detached + stdio ignore + unref, and the
 * error event rejects with the real cause (mirroring accounts.ts lines
 * 50-55).
 */
export async function openWithDefaultApp(path: string, deps?: ConfigUxDeps): Promise<void> {
  const spawnFn = deps?.spawn ?? seam?.spawn ?? spawn
  const platformName = (deps?.platform ?? seam?.platform ?? osPlatform)()
  const command = platformName === "win32" ? "cmd" : platformName === "darwin" ? "open" : "xdg-open"
  const args = platformName === "win32" ? ["/c", "start", "", path] : [path]
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawnFn(command, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.once("error", rejectPromise)
    child.once("close", () => resolvePromise())
    child.unref()
  })
}
