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

const DEFAULT_ACCOUNT: Account = { name: "Mistral Vibe", id: "mistral-vibe", main: true, credentials: undefined }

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
    if (seen.has(account.id))
      throw new Error(`Two accounts derive the same provider id "${account.id}" - give them distinct names.`)
    seen.add(account.id)
  }
  return accounts
}

export type ResolvedConfig = Readonly<Omit<z.infer<typeof PluginConfig>, "accounts"> & { accounts: readonly Account[] }>

/** Resolve the plugin configuration from opencode.json options alone. */
export function resolveConfig(options: unknown): ResolvedConfig {
  const parsed = PluginConfig.parse(options ?? {})
  const accounts = Object.freeze(normalizeAccounts(parsed.accounts))
  return Object.freeze({ ...parsed, accounts })
}
