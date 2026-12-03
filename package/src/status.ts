import type { Account } from "./config.js"
import { autoState as readAutoState, type AutoAccountState } from "./auto.js"
import { REQUIRED_VIBE_VERSION } from "./runtime.js"
import { priceTable, resolvePrice, type ApiPrice } from "./prices.js"
import { Catalog } from "./protocol.js"
import type { Field } from "./report.js"

// The visibility builders (plan-visibility-commands.md T1): PURE modules for
// the /opencode-mistral-vibe:status, :refresh and :models commands. Design
// contract (mirroring the report command's builder):
// - every read is injectable (per-call deps over the _setStatusDeps module
//   seam, undefined restores the production defaults) and every failure is
//   captured as a Field with its real cause, rendered inline - never masked,
//   never thrown;
// - status reads ONLY existing in-memory state: no fresh probes, no fetches;
//   the runtime line uses the never-install resolution path (resolvePython);
// - the refresh summary is a pure function over the post-refresh inputs the
//   command wiring hands in; the models list renders the LIVE prices the
//   bridge fetched with the catalog (no static table) plus the never-free
//   honesty line for models without a price entry;
// - each builder assembles exactly ONE message; the command layer steers it.

/** A collected value or its real failure cause. */
export type { Field } from "./report.js"

/** What a catalog read yields: the source plus the per-model authentication state. */
export interface CatalogState {
  source: string | undefined
  /** Models with `authenticated === true` (the ones the auto union carries). */
  authenticated: number
  total: number
  models: { id: string; authenticated: boolean }[]
}

/** One account's visibility snapshot: connection, catalog and auto-store state. */
export interface StatusAccount {
  name: string
  id: string
  main: boolean
  connected: Field<boolean>
  catalog: Field<CatalogState>
  auto: Field<Readonly<AutoAccountState>>
}

/** The runtime part of the status: the resolved interpreter and the managed runtime. */
export interface StatusRuntime {
  python: Field<string>
  managed: Field<string | undefined>
}

/** Everything the status message is built from. */
export interface StatusData {
  now: number
  accounts: Field<StatusAccount[]>
  runtime: StatusRuntime
}

/** One account's post-refresh summary: catalog and budget state. */
export interface RefreshAccount {
  name: string
  id: string
  catalog: Field<CatalogState>
  auto: Field<Readonly<AutoAccountState>>
}

/** Everything the refresh summary is built from. */
export interface RefreshData {
  auto: Field<{ id: string; name: string } | undefined>
  accounts: Field<RefreshAccount[]>
}

/** One account's models list: the account plus its catalog state. */
export interface ModelsAccount {
  name: string
  id: string
  catalog: Field<CatalogState>
}

/** Everything the models message is built from. */
export interface ModelsData {
  accounts: Field<ModelsAccount[]>
  prices: Field<Record<string, ApiPrice>>
}

/** Injectable reads; every field is optional and falls back to its production default. */
export interface StatusDeps {
  /** The configured accounts in config order (config.accounts, via the wiring). */
  accounts?: () => Promise<readonly Account[]>
  /** The raw stored catalog for one account (the catalogs map + storage fallback, via the wiring). */
  catalog?: (accountId: string) => Promise<unknown>
  /** The account's active integration connection, or undefined (ctx.integration.connection.active). */
  connection?: (accountId: string) => Promise<unknown>
  /** The in-process auto store for one account. Production default: autoState(). */
  autoState?: (accountId: string) => Readonly<AutoAccountState>
  /** The derived auto provider, or undefined when fewer than 2 accounts are configured (config.auto). */
  auto?: () => { id: string; name: string } | undefined
  /** The resolved interpreter, never installing (resolvePython, via the wiring). */
  python?: () => Promise<string>
  /** The managed runtime's interpreter, or undefined (managedRuntime(runtimeBase()), via the wiring). */
  managed?: () => string | undefined
  /** The price snapshot. Production default: the live price store (bridge-fetched). */
  prices?: () => Record<string, ApiPrice>
  /** The clock (injected for deterministic resets-in and cooldown rendering). */
  now?: () => number
}

// Test seam (mirrors _setReportDeps on report.ts): substitute the production
// reads so the whole suite stays offline and never touches real state.
// `undefined` restores the production defaults.
let seam: StatusDeps | undefined
export function _setStatusDeps(substitute: StatusDeps | undefined): void {
  seam = substitute
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const capture = <T>(read: () => T): Field<T> => {
  try {
    return { ok: true, value: read() }
  } catch (error) {
    return { ok: false, cause: describe(error) }
  }
}

const captureAsync = async <T>(read: () => Promise<T>): Promise<Field<T>> => {
  try {
    return { ok: true, value: await read() }
  } catch (error) {
    return { ok: false, cause: describe(error) }
  }
}

const defaultAccounts = async (): Promise<Account[]> => {
  throw new Error("the account reader is supplied by the command wiring (config.accounts)")
}

const defaultCatalog = async (): Promise<unknown> => {
  throw new Error(
    "the catalog reader is supplied by the command wiring (the catalogs map with the storage-backed fallback)",
  )
}

const defaultConnection = async (): Promise<unknown> => {
  throw new Error("the connection reader is supplied by the command wiring (ctx.integration.connection.active)")
}

const defaultAuto = (): { id: string; name: string } | undefined => {
  throw new Error("the auto-provider reader is supplied by the command wiring (config.auto)")
}

const defaultPython = async (): Promise<string> => {
  throw new Error("the interpreter reader is supplied by the command wiring (resolvePython from process.ts)")
}

const defaultManaged = (): string | undefined => {
  throw new Error("the managed-runtime reader is supplied by the command wiring (managedRuntime(runtimeBase()))")
}

type Wiring = Required<StatusDeps>

const resolveDeps = (deps: StatusDeps): Wiring => ({
  accounts: deps.accounts ?? seam?.accounts ?? defaultAccounts,
  catalog: deps.catalog ?? seam?.catalog ?? defaultCatalog,
  connection: deps.connection ?? seam?.connection ?? defaultConnection,
  autoState: deps.autoState ?? seam?.autoState ?? readAutoState,
  auto: deps.auto ?? seam?.auto ?? defaultAuto,
  python: deps.python ?? seam?.python ?? defaultPython,
  managed: deps.managed ?? seam?.managed ?? defaultManaged,
  prices: deps.prices ?? seam?.prices ?? priceTable,
  now: deps.now ?? seam?.now ?? Date.now,
})

/** Parses a raw stored catalog into the shared CatalogState, failures as real causes. */
const parseCatalog = (raw: unknown): Field<CatalogState> => {
  if (raw === undefined || raw === null) return { ok: false, cause: "no catalog loaded yet" }
  const parsed = Catalog.safeParse(raw)
  if (!parsed.success) return { ok: false, cause: `the stored catalog did not parse: ${parsed.error.message}` }
  const models = parsed.data.models.map((model) => ({ id: model.id, authenticated: model.authenticated }))
  return {
    ok: true,
    value: {
      source: parsed.data.source,
      authenticated: models.filter((model) => model.authenticated).length,
      total: models.length,
      models,
    },
  }
}

const readCatalogState = async (
  read: (accountId: string) => Promise<unknown>,
  accountId: string,
): Promise<Field<CatalogState>> => {
  const raw = await captureAsync(() => read(accountId))
  return raw.ok ? parseCatalog(raw.value) : raw
}

const HEADER =
  "opencode-mistral-vibe status: the snapshot below is the plugin's in-memory state - nothing was probed or fetched to build it."
const REFRESH_HEADER =
  "opencode-mistral-vibe refresh: the refresh ran on demand; the summary below is the state after it."
const MODELS_HEADER =
  "opencode-mistral-vibe models: the per-account lists below come from the plugin's in-memory catalogs."
const FOOTER =
  "The derived auto provider (mistral-vibe-auto, present with 2+ accounts) reads exactly these inputs - connection, authenticated models, budget, 429 cooldowns - to pick the account that serves each request."
const MODELS_FOOTER =
  "/opencode-mistral-vibe:refresh fetches fresh catalogs; the derived auto provider's union (mistral-vibe-auto, 2+ accounts) spans exactly these per-account lists, authenticated entries only."
const NO_PRICE = "no price entry yet (a blank cost in OpenCode means the same - never free usage)"

/** Collects the status snapshot: every read injectable, every failure captured, never thrown. */
export async function collectStatus(deps: StatusDeps = {}): Promise<StatusData> {
  const merged = resolveDeps(deps)
  const accounts = await captureAsync(merged.accounts)
  const statusAccounts: Field<StatusAccount[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            main: account.main,
            connected: await captureAsync(async () => (await merged.connection(account.id)) !== undefined),
            catalog: await readCatalogState(merged.catalog, account.id),
            auto: capture(() => merged.autoState(account.id)),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  return {
    now: merged.now(),
    accounts: statusAccounts,
    runtime: {
      python: await captureAsync(merged.python),
      managed: capture(merged.managed),
    },
  }
}

const formatDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

const renderModelsCount = (catalog: Field<CatalogState>): string =>
  catalog.ok
    ? `${catalog.value.authenticated}/${catalog.value.total} authenticated`
    : `unknown (real cause: ${catalog.cause})`

const renderBudget = (auto: Field<Readonly<AutoAccountState>>, now: number): string => {
  if (!auto.ok) return `unknown (real cause: ${auto.cause})`
  const state = auto.value
  if (state.budget) {
    const budget = state.budget
    const base =
      budget.currency !== undefined
        ? `${budget.remaining} ${budget.currency} remaining`
        : `${budget.remaining} remaining (currency not recorded)`
    const reset =
      budget.resetAt !== undefined && budget.resetAt > now ? `, resets in ${formatDuration(budget.resetAt - now)}` : ""
    const failures = state.budgetFailures > 0 ? `; ${state.budgetFailures} failed fetches so far` : ""
    return `${base}${reset}${failures}`
  }
  if (state.budgetError) {
    const cause =
      state.budgetError.message +
      (state.budgetError.status !== undefined ? ` (status ${state.budgetError.status})` : "")
    return `unknown (real cause: ${cause})`
  }
  return "unknown (no budget was fetched yet)"
}

const renderCooldown = (auto: Field<Readonly<AutoAccountState>>, now: number): string => {
  if (!auto.ok) return `unknown (real cause: ${auto.cause})`
  const state = auto.value
  const count =
    state.rateLimitCount > 0 ? `${state.rateLimitCount} 429s in the rolling 10-minute window` : "no recent 429s"
  if (state.cooldownUntil > now)
    return `cooling until ${new Date(state.cooldownUntil).toISOString()} (in ${formatDuration(state.cooldownUntil - now)}), ${count}`
  return `none active, ${count}`
}

const renderStatusAccount = (account: StatusAccount, now: number): string[] => {
  const state = account.connected.ok
    ? account.connected.value
      ? "connected"
      : "not connected"
    : `connection status unavailable (real cause: ${account.connected.cause})`
  return [
    `Account "${account.name}" (${account.id}${account.main ? ", main" : ""}): ${state}`,
    `  Models: ${renderModelsCount(account.catalog)}`,
    `  Budget: ${renderBudget(account.auto, now)}`,
    `  429 cooldown: ${renderCooldown(account.auto, now)}`,
  ]
}

const renderCatalogSource = (account: { name: string; id: string; catalog: Field<CatalogState> }): string =>
  `${account.name} (${account.id}): ` +
  (account.catalog.ok
    ? (account.catalog.value.source ?? "not recorded")
    : `unknown (real cause: ${account.catalog.cause})`)

const renderRuntime = (runtime: StatusRuntime): string => {
  const python = runtime.python.ok
    ? `interpreter ${runtime.python.value}`
    : `interpreter unknown (real cause: ${runtime.python.cause})`
  const managed = runtime.managed.ok
    ? runtime.managed.value
      ? `managed runtime: present (${runtime.managed.value})`
      : "managed runtime: absent"
    : `managed runtime: unknown (real cause: ${runtime.managed.cause})`
  return `Runtime: ${python}, pinned mistral-vibe ${REQUIRED_VIBE_VERSION}, ${managed}`
}

/** Assembles the ONE status message: header, accounts, catalog sources, runtime line, footer. */
export function buildStatusMessage(data: StatusData): string {
  const lines: string[] = [HEADER, ""]
  if (!data.accounts.ok) {
    lines.push(`Accounts: unavailable (real cause: ${data.accounts.cause})`)
    lines.push(`Catalog sources: unavailable (real cause: ${data.accounts.cause})`)
  } else if (data.accounts.value.length === 0) {
    lines.push("Accounts: no accounts are configured")
    lines.push("Catalog sources: no accounts are configured")
  } else {
    lines.push("Accounts:", ...data.accounts.value.map((account) => renderStatusAccount(account, data.now)).flat())
    lines.push("")
    lines.push("Catalog sources:", ...data.accounts.value.map(renderCatalogSource))
  }
  lines.push("")
  lines.push(renderRuntime(data.runtime))
  lines.push("")
  lines.push(FOOTER)
  return lines.join("\n")
}

/** Collects the post-refresh summary inputs (the refresh command's own reads are the wiring's). */
export async function collectRefresh(deps: StatusDeps = {}): Promise<RefreshData> {
  const merged = resolveDeps(deps)
  const auto = await captureAsync(async () => merged.auto())
  const accounts = await captureAsync(merged.accounts)
  const refreshAccounts: Field<RefreshAccount[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            catalog: await readCatalogState(merged.catalog, account.id),
            auto: capture(() => merged.autoState(account.id)),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  return { auto, accounts: refreshAccounts }
}

const renderBudgetState = (auto: Field<Readonly<AutoAccountState>>): string => {
  if (!auto.ok) return `budget: unknown (real cause: ${auto.cause})`
  const state = auto.value
  // A failure NEWER than the last good snapshot is the state after the
  // refresh - the stale remaining value must not mask it; an OLDER failure
  // under a fresher snapshot is superseded (the last good fetch keeps ruling).
  if (state.budgetError && (!state.budget || state.budgetError.at >= state.budget.fetchedAt))
    return `budget: fetch failed (real cause: ${state.budgetError.message}${state.budgetError.status !== undefined ? ` (status ${state.budgetError.status})` : ""})`
  if (state.budget)
    return state.budget.currency !== undefined
      ? `budget: ${state.budget.remaining} ${state.budget.currency} remaining`
      : `budget: ${state.budget.remaining} remaining (currency not recorded)`
  return "budget: unknown (no budget was fetched yet)"
}

const renderRefreshAccount = (account: RefreshAccount): string => {
  const catalog = account.catalog.ok
    ? `catalog ${account.catalog.value.source ?? "not recorded"}, ${account.catalog.value.authenticated}/${account.catalog.value.total} models authenticated`
    : `catalog: unknown (real cause: ${account.catalog.cause})`
  return `Account "${account.name}" (${account.id}): ${catalog}, ${renderBudgetState(account.auto)}`
}

/** Assembles the ONE refresh summary: header, per-account lines, the budget-refresh line. */
export function buildRefreshMessage(data: RefreshData): string {
  const lines: string[] = [REFRESH_HEADER, ""]
  if (!data.accounts.ok) lines.push(`Accounts: unavailable (real cause: ${data.accounts.cause})`)
  else if (data.accounts.value.length === 0) lines.push("Accounts: no accounts are configured")
  else lines.push(...data.accounts.value.map(renderRefreshAccount))
  lines.push("")
  lines.push(
    data.auto.ok
      ? data.auto.value
        ? "Budget refresh: ran (the same fetch the 5-minute auto cadence uses)."
        : "Budget refresh: skipped - no auto provider is configured (2+ accounts derive it; budgets are only fetched for its account ranking)."
      : `Budget refresh: unknown (real cause: ${data.auto.cause})`,
  )
  return lines.join("\n")
}

/** Collects the per-account model lists and the price table. */
export async function collectModels(deps: StatusDeps = {}): Promise<ModelsData> {
  const merged = resolveDeps(deps)
  const accounts = await captureAsync(merged.accounts)
  const modelsAccounts: Field<ModelsAccount[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            catalog: await readCatalogState(merged.catalog, account.id),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  return { accounts: modelsAccounts, prices: await captureAsync(async () => merged.prices()) }
}

const renderModelLine = (
  model: { id: string; authenticated: boolean },
  prices: Field<Record<string, ApiPrice>>,
): string => {
  const state = model.authenticated ? "authenticated" : "not authenticated"
  if (!prices.ok) return `${model.id}: ${state}, cost: unknown (real cause: ${prices.cause})`
  const price = resolvePrice(prices.value, model.id)
  if (!price) return `${model.id}: ${state}, ${NO_PRICE}`
  return (
    `${model.id}: ${state}, input ${price.input} / output ${price.output} / ` +
    `cache read ${price.cache.read} / cache write ${price.cache.write} USD per 1M tokens`
  )
}

const renderModelsAccount = (account: ModelsAccount, prices: Field<Record<string, ApiPrice>>): string[] => {
  const head = `Account "${account.name}" (${account.id}):`
  if (!account.catalog.ok) return [head, `models: unknown (real cause: ${account.catalog.cause})`]
  if (account.catalog.value.models.length === 0) return [head, "no models in the catalog yet"]
  return [head, ...account.catalog.value.models.map((model) => renderModelLine(model, prices))]
}

/** Assembles the ONE models message: header, per-account model lists, the refresh-and-union footer. */
export function buildModelsMessage(data: ModelsData): string {
  const lines: string[] = [MODELS_HEADER, ""]
  if (!data.accounts.ok) lines.push(`Accounts: unavailable (real cause: ${data.accounts.cause})`)
  else if (data.accounts.value.length === 0) lines.push("Accounts: no accounts are configured")
  else lines.push(...data.accounts.value.map((account) => renderModelsAccount(account, data.prices)).flat())
  lines.push("")
  lines.push(MODELS_FOOTER)
  return lines.join("\n")
}
