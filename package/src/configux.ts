import { accountSlug, validateNewAccountName } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import type { Account, AccountDraft } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { originalStorePath } from "@aiprimitivesstudio/mistral-vibe-runtime/accounts"

// The config-ux command core: a PURE module behind the /opencode-mistral-vibe:accounts
// command (plan-config-ux-02-execution.md T1, citing D1/D2/D3). Mirrors src/report.ts:
// offline, never thrown - the validation returns { ok: false, cause } with the REAL
// cause, so the command wiring steers it inline (never-mask). The module is
// steer-only: it NEVER writes a config file and NEVER deletes a credential store -
// the agent performs the surgical comment-preserving edit (and any explicitly
// confirmed deletion) under opencode's permission machinery.

export type { AccountDraft } from "@aiprimitivesstudio/mistral-vibe-runtime/config"

/** The accounts argument, parsed: one of the four verbs or the usage request. */
export type ParsedAccountsArg =
  | { verb: "add"; name: string }
  | { verb: "remove"; name: string; deleteCredentials: boolean }
  | { verb: "rename"; oldName: string; newName: string }
  | { verb: "login"; name: string }
  | { verb: "usage" }

/**
 * Parse the accounts command's argument (the text after the command name):
 * trim, the verb token, the --delete-credentials flag for remove, the two
 * names for rename and the one name for login (exactly that, else usage).
 * Bare or unknown input asks for usage - the wiring steers the usage message
 * listing all four verbs plus the configured accounts (the command's own
 * name-or-id matching pattern). accounts is the configured view, passed for
 * call-site symmetry with that pattern; parsing stays purely syntactic - the
 * semantic validation lives in validateNewAccountName/validateRename.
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
  if (verb === "login") {
    // The whole tail is the account name (the former login command's
    // semantics): multi-word names ("Mistral Vibe") are one name.
    if (rest.length === 0) return { verb: "usage" }
    return { verb: "login", name: rest.join(" ") }
  }
  return { verb: "usage" }
}

// The exact D3 text (phase-1, block D3): byte-exact, never rewrapped.
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

/**
 * Build the ONE add instruction (D3 (1)): the edit sets the accounts array
 * of the plugin options to the COMPLETE resolved proposal - the main entry
 * first with "main": true, then every existing named account, then the new
 * one - so the visible config never lies and, with the config layer's merge
 * semantics, even a sloppy edit that drops the main entry resolves
 * identically (defense in depth). The surgical comment-preserving edit
 * instruction, the pinned reload/restart wording and the launch-now chain
 * follow: the guided login launches with the add, and once OpenCode reloads
 * the config the account appears in /connect already logged in with its
 * models under its namespace. An ALREADY configured name (matched
 * case-insensitively) is the D3 (2) idempotent path: no edit instruction -
 * the steer says the account is already configured and points at the login
 * verb.
 */
export function buildAddInstruction(draft: AccountDraft, accounts: readonly Account[]): string {
  const names = accounts.map((account) => account.name)
  if (names.some((name) => name.toLowerCase() === draft.name.toLowerCase()))
    return `The account "${draft.name}" is already configured (names match case-insensitively) - there is nothing to add. Run /opencode-mistral-vibe:accounts login ${draft.name} to enter the guided login for it.`
  // The proposal: the main account first (its resolved name, "main": true),
  // every existing named account in configured order, the new entry last.
  const entries = [
    `  { "name": ${JSON.stringify(accounts.find((account) => account.main)?.name ?? "Mistral Vibe")}, "main": true }`,
    ...accounts.filter((account) => !account.main).map((account) => `  { "name": ${JSON.stringify(account.name)} }`),
    `  { "name": ${JSON.stringify(draft.name)} }`,
  ]
  return [
    `To add the Vibe account "${draft.name}", edit the OpenCode config file surgically: set the \`accounts\` array of the opencode-mistral-vibe plugin options to exactly the entries below - the main account first (with "main": true), then every existing named account, then the new one - and preserve every comment (the file is JSONC; change nothing else):`,
    `[\n${entries.join(",\n")}\n]`,
    `Currently configured accounts: ${names.length > 0 ? names.join(", ") : "none"}.`,
    RELOAD_RESTART,
    `The guided login for "${draft.name}" is launching now: once OpenCode reloads the config, the account appears in /connect already logged in and its models appear under the Mistral Vibe provider as ${accountSlug(draft.name)}/<model>.`,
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
    `After the reload, the account's card disappears from /connect. The stored model catalog of the removed account (keyed catalog:${account.id}) is left in place - scoped and harmless.`,
  ]
  if (opts.deleteCredentials)
    lines.push(
      `The user asked to delete the credentials too: delete the file at ${store} yourself, but only after the user explicitly confirms it in this session - opencode's permission machinery is the backstop, and the plugin never deletes credential stores${isMain ? " (and this is the ORIGINAL store the vibe CLI itself uses - make sure the user understands that)" : ""}.`,
    )
  return lines.join("\n\n")
}

/**
 * Build the ONE rename instruction (D3 (4)). Named account: the config edit
 * AND the store-file rename with the exact old and new paths, both account
 * ids named, the namespace consequence (model references move to the new
 * namespace), the reload/restart wording. Main account: config-only, with the
 * store-untouched note (the original store follows the main account
 * regardless of name - accounts.ts originalStorePath) and the
 * no-model-reference-change guarantee (the main account's models stay
 * unprefixed).
 */
export function buildRenameInstruction(
  oldName: string,
  newName: string,
  account: AccountDraft,
  draft: AccountDraft,
): string {
  const configEdit = `edit the OpenCode config file surgically: in the \`accounts\` array of the opencode-mistral-vibe plugin options, change \`{ "name": "${oldName}" }\` to \`{ "name": "${newName}" }\` (preserve every comment - the file is JSONC)`
  const ids = `The account's id changes with the name: ${account.id} becomes ${draft.id} - reconnect the account under its new name in /connect after the reload.`
  if (account.credentials === undefined)
    return [
      `To rename the Vibe account "${oldName}" to "${newName}", ${configEdit}.`,
      `"${oldName}" is the main account: its login lives in the ORIGINAL credential store at ${originalStorePath()}, which stays untouched - do not rename, move or delete it; a main-account rename is a config edit only.`,
      ids,
      `The rename is cosmetic only - no model reference changes (the main account's models stay unprefixed).`,
      RELOAD_RESTART,
    ].join("\n\n")
  return [
    `To rename the Vibe account "${oldName}" to "${newName}", do both of these:`,
    `1. ${configEdit}.`,
    `2. Rename the account's credential store file from ${account.credentials} to ${draft.credentials} - a plain file rename (move the file, change nothing inside it); this preserves the login.`,
    ids,
    `Model references follow the namespace: mistral-vibe/${accountSlug(oldName)}/<model> becomes mistral-vibe/${accountSlug(newName)}/<model> after the reload - update every saved reference.`,
    RELOAD_RESTART,
  ].join("\n\n")
}

/**
 * Validate a rename: the old name resolves case-insensitively (or by
 * account id, the command's name-or-id matching), the new name passes
 * validateNewAccountName against the OTHER accounts, and the main-account
 * exception surfaces as the draft's credentials === undefined (the original
 * store follows the main account regardless of name).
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
