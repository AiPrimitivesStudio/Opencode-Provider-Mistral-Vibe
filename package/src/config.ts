import { homedir } from "node:os"
import { join } from "node:path"
import { z } from "zod"

// The ONLY configuration surface: opencode.json plugin options
// ("plugins": [{ "package": ..., "options": {...} }]), resolved once from
// context.options in setup(). Env variables are NOT supported - this module
// never reads the environment, and there are no overrides, aliases or
// compat shims for the removed environment variables
// (README's Configuration section carries the migration table).

export const PluginConfig = z.strictObject({
  /** Interpreter override: use this Python for the bridge (resolution first choice). */
  python: z.string().optional(),
  /** Path to the vibe launcher binary, when discovery should not scan. */
  vibePath: z.string().optional(),
  /** Keep a prewarmed bridge worker for the next request. Default: true. */
  prewarm: z.boolean().default(true),
  /** uv binary override for the managed-runtime bootstrap. */
  uv: z.string().optional(),
  /** Base Python for the managed-runtime venv installer. */
  basePython: z.string().optional(),
  /** Install the pinned runtime automatically when discovery fails. Default: true. */
  autoInstall: z.boolean().default(true),
  /** Check npm for plugin updates and notify. Default: true. */
  updateCheck: z.boolean().default(true),
  /**
   * Mistral Vibe accounts. Absent = the single default account (the original
   * `~/.vibe/file_keyring.json`, untouched). Each named account is one
   * provider with its own credential file (`~/.vibe/file_keyring.<slug>.json`);
   * at most one account may set `main: true` to use the ORIGINAL store.
   */
  accounts: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1),
        main: z.boolean().default(false),
      }),
    )
    .min(1)
    .optional(),
})

/** A normalized Mistral Vibe account: one provider, one credential store. */
export interface Account {
  /** Display name, exactly as configured. */
  readonly name: string
  /** Provider id: `mistral-vibe-<slug>` (a slug already prefixed is not double-prefixed). */
  readonly id: string
  /** True for THE account that uses the original `~/.vibe/file_keyring.json`. */
  readonly main: boolean
  /** The account's credential file (`~/.vibe/file_keyring.<slug>.json`); undefined for the main account. */
  readonly credentials: string | undefined
}

/**
 * An account as a config edit would draft it: the shape the config-ux command
 * core (src/configux.ts) builds and validates before the edit exists. Same
 * contract as Account minus `main` - a draft with `credentials: undefined` IS
 * the main account (it uses the original store).
 */
export interface AccountDraft {
  /** Display name, exactly as the draft configures it. */
  readonly name: string
  /** Provider id: `mistral-vibe-<slug>` (a slug already prefixed is not double-prefixed). */
  readonly id: string
  /** The account's credential file (`~/.vibe/file_keyring.<slug>.json`); undefined for the main account. */
  readonly credentials: string | undefined
}

const DEFAULT_ACCOUNT: Account = { name: "Mistral Vibe", id: "mistral-vibe", main: true, credentials: undefined }

/** The derived auto-selecting provider's id. Reserved: no account may derive it. */
export const AUTO_PROVIDER_ID = "mistral-vibe-auto"
const AUTO_PROVIDER_NAME = "Mistral Vibe Auto"

/**
 * The derived auto-selecting provider, present on ResolvedConfig only when 2+
 * accounts are configured. It has no credentials of its own - every request it
 * serves runs through the account the auto router selected.
 */
export interface AutoProvider {
  readonly id: string
  readonly name: string
}

/** Slugify an account name: lowercase, non-alphanumeric runs collapse to single hyphens. */
export function accountSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

const accountId = (slug: string) => (slug.startsWith("mistral-vibe") ? slug : `mistral-vibe-${slug}`)

const credentialFile = (slug: string) => join(homedir(), ".vibe", `file_keyring.${slug}.json`)

function normalizeAccounts(input: { name: string; main: boolean }[] | undefined): Account[] {
  if (input === undefined) return [DEFAULT_ACCOUNT]
  const mains = input.filter((account) => account.main)
  if (mains.length > 1)
    throw new Error(
      `Only one account may set main: true (got ${mains.length}: "${mains.map((account) => account.name).join('", "')}"). ` +
        "The main account is the one that uses the original ~/.vibe credential store.",
    )
  const accounts: Account[] = input.map((account) => {
    const slug = accountSlug(account.name)
    return {
      name: account.name,
      id: accountId(slug),
      main: account.main,
      credentials: account.main ? undefined : credentialFile(slug),
    }
  })
  const seen = new Set<string>()
  for (const account of accounts) {
    if (account.id === AUTO_PROVIDER_ID)
      throw new Error(
        `The account name "${account.name}" derives the reserved provider id "${AUTO_PROVIDER_ID}" - that id belongs to the derived auto provider. Rename the account.`,
      )
    if (seen.has(account.id))
      throw new Error(`Two accounts derive the same provider id "${account.id}" - give them distinct names.`)
    seen.add(account.id)
  }
  return accounts
}

/**
 * Validate a NEW account name against the same rules normalizeAccounts
 * enforces at load time (the config-time rules): non-empty after trim, the
 * derived provider id must not be the reserved auto id, no case-insensitive
 * duplicate name, no duplicate derived id. On success the draft carries the
 * derived id and the account's own credential-file path; a command-created
 * account is never the main account, so its credentials are always that path.
 * Never throws: the failure comes back as { ok: false, cause } with the real
 * reason, mirroring the normalizeAccounts error texts.
 */
export function validateNewAccountName(
  name: string,
  existing: readonly AccountDraft[],
): { ok: true; draft: AccountDraft } | { ok: false; cause: string } {
  const trimmed = name.trim()
  if (trimmed.length === 0)
    return { ok: false, cause: "The account name is empty after trimming - give the account a non-empty name." }
  const slug = accountSlug(trimmed)
  const id = accountId(slug)
  if (id === AUTO_PROVIDER_ID)
    return {
      ok: false,
      cause: `The account name "${trimmed}" derives the reserved provider id "${AUTO_PROVIDER_ID}" - that id belongs to the derived auto provider. Rename the account.`,
    }
  const duplicate = existing.find((account) => account.name.toLowerCase() === trimmed.toLowerCase())
  if (duplicate !== undefined)
    return {
      ok: false,
      cause: `An account named "${duplicate.name}" is already configured (names match case-insensitively) - pick a different name.`,
    }
  if (existing.some((account) => account.id === id))
    return { ok: false, cause: `Two accounts derive the same provider id "${id}" - give them distinct names.` }
  return { ok: true, draft: { name: trimmed, id, credentials: credentialFile(slug) } }
}

export type ResolvedConfig = Readonly<
  Omit<z.infer<typeof PluginConfig>, "accounts"> & { accounts: readonly Account[]; auto: AutoProvider | undefined }
>

/** Resolve the plugin configuration from opencode.json options alone. */
export function resolveConfig(options: unknown): ResolvedConfig {
  const parsed = PluginConfig.parse(options ?? {})
  const accounts = Object.freeze(normalizeAccounts(parsed.accounts))
  const auto: AutoProvider | undefined =
    accounts.length >= 2 ? Object.freeze({ id: AUTO_PROVIDER_ID, name: AUTO_PROVIDER_NAME }) : undefined
  return Object.freeze({ ...parsed, accounts, auto })
}
