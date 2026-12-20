import { accountSlug, validateNewAccountName } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import type { Account, AccountDraft } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import type { CopyResult } from "@aiprimitivesstudio/mistral-vibe-runtime/accounts"

// The config-ux command core: a PURE module behind the /opencode-mistral-vibe:accounts
// command (plan-config-ux-02-execution.md T1, citing D1/D2/D3). Mirrors src/report.ts:
// offline, never thrown - the validation returns { ok: false, cause } with the REAL
// cause, so the command wiring steers it inline (never-mask). The module is
// steer-only: it NEVER writes a config file and NEVER deletes a credential store -
// the agent performs the surgical comment-preserving edit (and any explicitly
// confirmed deletion) under opencode's permission machinery. ALL-NAMED: every
// account is a named account with its own credential store
// (~/.vibe/file_keyring.<slug>.json) and its own model namespace (<slug>/<model>);
// no account is ever special, and no steer here names the original store.

export type { AccountDraft } from "@aiprimitivesstudio/mistral-vibe-runtime/config"

/** The accounts argument, parsed: one of the four verbs or the usage request. */
export type ParsedAccountsArg =
  | { verb: "add"; name: string; copyLogin: boolean }
  | { verb: "remove"; name: string; deleteCredentials: boolean }
  | { verb: "rename"; oldName: string; newName: string }
  | { verb: "login"; name: string }
  | { verb: "usage" }

/**
 * Parse the accounts command's argument (the text after the command name):
 * trim, the verb token, the optional --copy-login flag for add (accepted on
 * add only), the --delete-credentials flag for remove, the two names for
 * rename and the one name for login (exactly that, else usage). Bare or
 * unknown input asks for usage - the wiring steers the usage message listing
 * all four verbs plus the configured accounts (the command's own name-or-id
 * matching pattern). accounts is the configured view, passed for call-site
 * symmetry with that pattern; parsing stays purely syntactic - the semantic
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
    const copyLogin = rest.includes("--copy-login")
    const names = rest.filter((token) => token !== "--copy-login")
    if (names.length !== 1) return { verb: "usage" }
    return { verb: "add", name: names[0], copyLogin }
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
    // semantics): multi-word names are one name.
    if (rest.length === 0) return { verb: "usage" }
    return { verb: "login", name: rest.join(" ") }
  }
  return { verb: "usage" }
}

// The exact D3 text (phase-1, block D3): byte-exact, never rewrapped.
const RELOAD_RESTART =
  "OpenCode watches its config files and reloads them on save (config.updated); if the new provider does not appear in /connect after the reload, restart the OpenCode server (opencode service restart) - rapid double reloads can leave plugins unloaded (anomalyco/opencode#60229)"

/**
 * The --copy-login outcome as the wiring hands it in: the runtime's CopyResult,
 * or the real fs failure's cause after the wiring catches copyOriginalStoreOnce's
 * throw (never masked).
 */
export type CopyLoginOutcome = CopyResult | { status: "error"; cause: string }

/**
 * Word the REAL --copy-login outcome for the add steer: the wiring runs
 * copyOriginalStoreOnce (the one-time original-store copy) BEFORE launching the
 * guided sign-in and hands the verdict in. Every wording carries the
 * read-only promise - the original store is only ever read; it stays the vibe
 * CLI's own estate, never modified, moved or deleted.
 */
export function copyOutcomeLine(outcome: CopyLoginOutcome, draft: AccountDraft): string {
  switch (outcome.status) {
    case "copied":
      return `The --copy-login copy succeeded: the existing login was copied from the original store at ~/.vibe/file_keyring.json into the new account's own store at ${draft.credentials}. The original store is only ever read - it is never modified, moved or deleted.`
    case "skipped-source-absent":
      return `The --copy-login copy found no original store at ~/.vibe/file_keyring.json, so nothing was copied and the guided sign-in starts fresh into the new account's own store at ${draft.credentials}. The original store is only ever read - it is never modified, moved or deleted.`
    case "skipped-target-exists":
      return `The --copy-login copy skipped: the new account's own store at ${draft.credentials} already exists, so nothing was copied and nothing was overwritten. The original store is only ever read - it is never modified, moved or deleted.`
    case "error":
      return `The --copy-login copy failed: ${outcome.cause} The original store is only ever read - it is never modified, moved or deleted.`
  }
}

/**
 * Build the ONE add instruction (D3 (1)): the edit sets the accounts array
 * of the plugin options to the COMPLETE resolved proposal - every already
 * configured account in its configured order, then the new one - so the
 * visible config never lies. All-named: every entry is `{ "name": ... }`, no
 * entry is ever special. The surgical comment-preserving edit instruction,
 * the pinned reload/restart wording and the launch-now chain follow: the
 * guided login launches with the add, and once OpenCode reloads the config
 * the account appears in /connect already logged in with its models under its
 * namespace. With --copy-login the wiring copies the original store into the
 * new account's own store BEFORE the sign-in and hands the REAL outcome in
 * (copyOutcomeLine); that outcome block is then part of this message, and
 * without the flag no copy wording appears at all. An ALREADY configured
 * name (matched case-insensitively) is the D3 (2) idempotent path: no edit
 * instruction - the steer says the account is already configured and points
 * at the login verb.
 */
export function buildAddInstruction(
  draft: AccountDraft,
  accounts: readonly Account[],
  opts: { copyOutcome?: CopyLoginOutcome } = {},
): string {
  const names = accounts.map((account) => account.name)
  if (names.some((name) => name.toLowerCase() === draft.name.toLowerCase()))
    return `The account "${draft.name}" is already configured (names match case-insensitively) - there is nothing to add. Run /opencode-mistral-vibe:accounts login ${draft.name} to enter the guided login for it.`
  // The proposal: every existing account in configured order, the new entry last.
  const entries = [
    ...accounts.map((account) => `  { "name": ${JSON.stringify(account.name)} }`),
    `  { "name": ${JSON.stringify(draft.name)} }`,
  ]
  return [
    `To add the Vibe account "${draft.name}", edit the OpenCode config file surgically: set the \`accounts\` array of the opencode-mistral-vibe plugin options to exactly the entries below - every already configured account in its configured order, then the new one - and preserve every comment (the file is JSONC; change nothing else):`,
    `[\n${entries.join(",\n")}\n]`,
    `Currently configured accounts: ${names.length > 0 ? names.join(", ") : "none"}.`,
    RELOAD_RESTART,
    ...(opts.copyOutcome !== undefined ? [copyOutcomeLine(opts.copyOutcome, draft)] : []),
    `The guided login for "${draft.name}" is launching now: once OpenCode reloads the config, the account appears in /connect already logged in and its models appear under the Mistral Vibe provider as ${accountSlug(draft.name)}/<model>.`,
  ].join("\n\n")
}

/**
 * Build the ONE remove instruction (D3 (3)): the exact fragment to remove,
 * the account's OWN credential store path named and KEPT by default; with
 * --delete-credentials the agent-side deletion instruction, only after the
 * user's explicit confirmation with opencode's permission machinery as the
 * backstop - the plugin itself never deletes credential stores. Every
 * account's store is its own file_keyring.<slug>.json, so the keep-note and
 * the deletion instruction are uniform for every account.
 */
export function buildRemoveInstruction(
  name: string,
  account: AccountDraft,
  opts: { deleteCredentials: boolean },
): string {
  const store = account.credentials
  const lines = [
    `To remove the Vibe account "${name}", edit the OpenCode config file surgically: remove the \`{ "name": "${name}" }\` entry from the \`accounts\` array of the opencode-mistral-vibe plugin options (preserve every comment - the file is JSONC; change nothing else).`,
    `The account's credential store at ${store} is KEPT - nothing is deleted by this edit.`,
    `After the reload, the account's card disappears from /connect. The stored model catalog of the removed account (keyed catalog:${account.id}) is left in place - scoped and harmless.`,
  ]
  if (opts.deleteCredentials)
    lines.push(
      `The user asked to delete the credentials too: delete the file at ${store} yourself, but only after the user explicitly confirms it in this session - opencode's permission machinery is the backstop, and the plugin never deletes credential stores.`,
    )
  return lines.join("\n\n")
}

/**
 * Build the ONE rename instruction (D3 (4)). UNIFORM for every account: the
 * config edit AND the store-file rename with the exact old and new paths,
 * both account ids named, the namespace consequence (model references move to
 * the new namespace), the reload/restart wording. Every account is a named
 * account with its own store, so every rename moves that store file.
 */
export function buildRenameInstruction(
  oldName: string,
  newName: string,
  account: AccountDraft,
  draft: AccountDraft,
): string {
  const configEdit = `edit the OpenCode config file surgically: in the \`accounts\` array of the opencode-mistral-vibe plugin options, change \`{ "name": "${oldName}" }\` to \`{ "name": "${newName}" }\` (preserve every comment - the file is JSONC)`
  const ids = `The account's id changes with the name: ${account.id} becomes ${draft.id} - reconnect the account under its new name in /connect after the reload.`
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
 * The outcome of a programmatic config edit (accountsedit stageAccountsWrite
 * -> apply): the real file path and the timestamped backup written first.
 */
export type AppliedWrite = { path: string; backup: string }

/**
 * The add confirmation, steered when the command performed the config edit
 * itself (the programmatic path): what was done and where - the real config
 * path, the timestamped backup, nothing else changed - plus the same
 * launch-now chain and (with --copy-login) the real copy outcome line the
 * steer path carries. A confirmation, not an instruction: the edit already
 * happened.
 */
export function buildAddedConfirmation(
  draft: AccountDraft,
  result: AppliedWrite,
  opts: { copyOutcome?: CopyLoginOutcome } = {},
): string {
  return [
    `The Vibe account "${draft.name}" is added: the OpenCode config file at ${result.path} now lists it in the plugin's \`accounts\` array, and a timestamped backup of the previous file was written to ${result.backup} first - nothing else in the file changed.`,
    RELOAD_RESTART,
    ...(opts.copyOutcome !== undefined ? [copyOutcomeLine(opts.copyOutcome, draft)] : []),
    `The guided login for "${draft.name}" is launching now: once OpenCode reloads the config, the account appears in /connect already logged in and its models appear under the Mistral Vibe provider as ${accountSlug(draft.name)}/<model>.`,
  ].join("\n\n")
}

/**
 * The remove confirmation, steered when the command performed the config edit
 * itself: the account is gone from the config (real path + backup named), the
 * account's OWN credential store is KEPT - the edit deletes nothing - and
 * the stored model catalog note stays uniform. With --delete-credentials the
 * agent-side deletion instruction is carried VERBATIM: that deletion is the
 * agent's job under the user's explicit confirmation and opencode's permission
 * machinery - the plugin never deletes credential stores, programmatically or
 * by steer.
 */
export function buildRemovedConfirmation(
  name: string,
  account: AccountDraft,
  result: AppliedWrite,
  opts: { deleteCredentials: boolean },
): string {
  const lines = [
    `The Vibe account "${name}" is removed: the OpenCode config file at ${result.path} no longer lists it in the plugin's \`accounts\` array, and a timestamped backup of the previous file was written to ${result.backup} first - nothing else in the file changed.`,
    `The account's credential store at ${account.credentials} is KEPT - nothing was deleted by this edit.`,
    `After the reload, the account's card disappears from /connect. The stored model catalog of the removed account (keyed catalog:${account.id}) is left in place - scoped and harmless.`,
  ]
  if (opts.deleteCredentials)
    lines.push(
      `The user asked to delete the credentials too: delete the file at ${account.credentials} yourself, but only after the user explicitly confirms it in this session - opencode's permission machinery is the backstop, and the plugin never deletes credential stores.`,
    )
  return lines.join("\n\n")
}

/**
 * The rename confirmation, steered when the command performed BOTH halves
 * itself: the config edit (real path + backup) and the credential store file
 * move old -> new (a plain rename; the bytes are unchanged, the login is
 * preserved). Names both account ids and the namespace consequence, with the
 * pinned reload/restart wording.
 */
export function buildRenamedConfirmation(
  oldName: string,
  newName: string,
  account: AccountDraft,
  draft: AccountDraft,
  result: AppliedWrite,
): string {
  return [
    `The Vibe account "${oldName}" is renamed to "${newName}": the OpenCode config file at ${result.path} lists the account under its new name (a timestamped backup of the previous file was written to ${result.backup} first - nothing else in the file changed), and the account's credential store was moved from ${account.credentials} to ${draft.credentials} - a plain file rename, the bytes unchanged, the login preserved.`,
    `The account's id changes with the name: ${account.id} becomes ${draft.id} - reconnect the account under its new name in /connect after the reload.`,
    `Model references follow the namespace: mistral-vibe/${accountSlug(oldName)}/<model> becomes mistral-vibe/${accountSlug(newName)}/<model> after the reload - update every saved reference.`,
    RELOAD_RESTART,
  ].join("\n\n")
}

/**
 * Validate a rename: the old name resolves case-insensitively (or by
 * account id, the command's name-or-id matching), the new name passes
 * validateNewAccountName against the OTHER accounts, and the draft always
 * carries the new account's own credential-file path - every account is a
 * named account with its own store, so every rename moves that store file.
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
  return { ok: true, account, draft: validated.draft }
}
