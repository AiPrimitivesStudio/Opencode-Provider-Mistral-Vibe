import { spawn } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import type { Account, ResolvedConfig } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import { accountHome } from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import {
  autoState as readAutoState,
  type AutoAccountState,
  type BudgetWindow,
} from "@aiprimitivesstudio/mistral-vibe-runtime/auto"
import { environment, run } from "@aiprimitivesstudio/mistral-vibe-runtime/process"
import {
  REQUIRED_VIBE_VERSION,
  isCompatible,
  probeVersion as runtimeProbeVersion,
} from "@aiprimitivesstudio/mistral-vibe-runtime/runtime"
import { priceTable, resolvePrice, type ApiPrice } from "./prices.js"
import { distinctWindows, usageRecord, type UsageAccountRecord } from "./usage.js"
import { Catalog, type Catalog as CatalogType } from "@aiprimitivesstudio/mistral-vibe-runtime/protocol"
import { LOG_POINTERS, type Field } from "./report.js"

// The visibility builders (plan-visibility-commands.md T1): PURE modules for
// the /opencode-mistral-vibe:status, :refresh and :models commands. Design
// contract (mirroring the report command's builder):
// - every read is injectable (per-call deps over the _setStatusDeps module
//   seam, undefined restores the production defaults) and every failure is
//   captured as a Field with its real cause, rendered inline - never masked,
//   never thrown;
// - the status SNAPSHOT reads ONLY existing in-memory state: no fresh probes,
//   no fetches; the runtime line uses the never-install resolution path
//   (resolvePython); the HEALTH sections below the snapshot are the five
//   zero-spend probes the doctor command used to run alone (the version gate
//   against the pinned version, the per-account credential stores, the
//   keyring-backend import, the per-account bridge probes, the diagnostics
//   log stat) - all injectable through the same seam, the spawning ones
//   gated behind the accounts/interpreter reads so the no-wiring case never
//   spawns;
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

/** One account's visibility snapshot: connection, catalog, auto-store and usage-record state. */
export interface StatusAccount {
  name: string
  id: string
  /** The account's own credential store path (account.credentials; the Paths section renders it). */
  credentialsPath: string
  /** The account's per-account session home (the 4.1.1 layout, derived from the namespace). */
  sessionHome: string
  connected: Field<boolean>
  catalog: Field<CatalogState>
  auto: Field<Readonly<AutoAccountState>>
  /** The plugin-local usage record (its lastError survives successful fetches; its identity email rides the head line). */
  usage: Field<Readonly<UsageAccountRecord> | undefined>
}

/** The runtime part of the status: the resolved interpreter and the managed runtime. */
export interface StatusRuntime {
  python: Field<string>
  managed: Field<string | undefined>
}

/** One credential store's health: existence and JSON readability, content never read. */
export type StoreProbe =
  | { state: "exists-readable" }
  | { state: "exists-unparseable"; cause: string }
  | { state: "missing" }
  | { state: "unreadable"; cause: string }

/** One account's store-probe section. */
export interface StoreSection {
  name: string
  id: string
  path: string
  probe: Field<StoreProbe>
}

/** The keyring-backend import probe result (no store is ever opened). */
export type BackendProbe = { ok: true } | { ok: false; cause: string }

/** One account's bridge-probe section. */
export interface BridgeSection {
  name: string
  id: string
  probe: Field<CatalogState>
}

/** The diagnostics log's stat result (never read). */
export type LogProbe = { exists: true; size: number } | { exists: false; cause?: string }

/** Everything the status message is built from: the snapshot plus the five health probes. */
export interface StatusData {
  now: number
  accounts: Field<StatusAccount[]>
  runtime: StatusRuntime
  /** The runtime version-vs-pin verdict (the version probe over the resolved interpreter). */
  version: Field<string | undefined>
  stores: Field<StoreSection[]>
  backend: Field<BackendProbe>
  bridges: Field<BridgeSection[]>
  log: Field<LogProbe>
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
  /** The clock (the limited branch renders the probe-in duration against it). */
  now: number
  auto: Field<ResolvedConfig["auto"]>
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
  /**
   * The plugin-local usage record for one account (its lastError - the last
   * failure cause that survives successful fetches - renders beside the
   * runtime store's failure count in the budget line). Production default:
   * usageRecord from src/usage.ts (the same store the fetch wrapper records
   * into; a fresh plugin instance's store is empty, so the count renders
   * alone, never an invented cause).
   */
  usage?: (accountId: string) => Readonly<UsageAccountRecord> | undefined
  /** The derived auto route's reader, or undefined when fewer than 2 accounts are configured (config.auto). */
  auto?: () => ResolvedConfig["auto"]
  /** The resolved interpreter, never installing (resolvePython, via the wiring). */
  python?: () => Promise<string>
  /** The managed runtime's interpreter, or undefined (managedRuntime(runtimeBase()), via the wiring). */
  managed?: () => string | undefined
  /** The price snapshot. Production default: the live price store (bridge-fetched). */
  prices?: () => Record<string, ApiPrice>
  /** The clock (injected for deterministic resets-in and cooldown rendering). */
  now?: () => number
  /** The mistral-vibe version probe. Production default: runtime.ts's probeVersion (the seedable cache). */
  probeVersion?: (python: string) => Promise<string | undefined>
  /** One store's health check. Production default: probeStore. */
  store?: (path: string) => Promise<StoreProbe>
  /**
   * The backend import probe, run under ONE account's bridge environment.
   * ALL-NAMED: environment(account) is required, so the probe takes the
   * account whose environment the bridge runs in - with no accounts there is
   * no bridge environment and the probe reports that instead of running.
   * Production default: probeBackend.
   */
  backend?: (python: string, account: Account) => Promise<BackendProbe>
  /** One account's zero-spend bridge probe. Production default: probeBridge. */
  bridge?: (account: Account) => Promise<{ catalog: CatalogType | undefined }>
  /** The diagnostics log's stat. Production default: probeLog. */
  log?: (path: string) => Promise<LogProbe>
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

const defaultAuto = (): ResolvedConfig["auto"] => {
  throw new Error("the auto-route reader is supplied by the command wiring (config.auto)")
}

const defaultPython = async (): Promise<string> => {
  throw new Error("the interpreter reader is supplied by the command wiring (resolvePython from process.ts)")
}

const defaultManaged = (): string | undefined => {
  throw new Error("the managed-runtime reader is supplied by the command wiring (managedRuntime(runtimeBase()))")
}

// --- the production health-probe implementations (exported: the hermetic ones
// are unit-tested directly against tmpdir fixtures, the spawning ones against
// the scripted fake bridge and the test interpreter; the seam substitutes
// them wholesale so unit tests never spawn anything) ---

/**
 * One credential store's health: existence and JSON parseability, with the
 * content read only to parse and then discarded. An unparseable store's real
 * cause is content-redacted: Node's JSON parse errors quote a content snippet
 * (V8: `Unexpected token 'x', "<snippet>" is not valid JSON`), and a snippet
 * of credential material must never reach the steered message.
 */
export const probeStore = async (path: string): Promise<StoreProbe> => {
  let content: string
  try {
    content = await readFile(path, "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "unreadable", cause: describe(error) }
  }
  try {
    JSON.parse(content)
    return { state: "exists-readable" }
  } catch (error) {
    return {
      state: "exists-unparseable",
      cause: describe(error).replace(/"[^"]*"/g, '"<store content redacted>"'),
    }
  }
}

/**
 * The keyring-backend import probe: spawn the resolved python with
 * `import vibe_file_keyring` under ONE account's bridge environment - the
 * environment(account) trio (the backend ships in the plugin's own src
 * directory, so a loadable probe proves the PYTHONPATH rode along). Zero store
 * access: the probe imports the module, nothing else. With no account there
 * is no bridge environment, so the caller must pass the account it runs for.
 */
export const probeBackend = (python: string, account: Account): Promise<BackendProbe> =>
  new Promise((resolve) => {
    const child = spawn(python, ["-c", "import vibe_file_keyring"], {
      windowsHide: true,
      env: JSON.parse(environment(account)) as NodeJS.ProcessEnv,
    })
    let stderr = ""
    child.stderr?.on("data", (chunk) => (stderr += chunk))
    child.on("error", (error) => resolve({ ok: false, cause: describe(error) }))
    child.on("close", (code) =>
      resolve(code === 0 ? { ok: true } : { ok: false, cause: stderr.trim() || `exit code ${code}` }),
    )
  })

/**
 * One account's zero-spend bridge probe: a single `{"type": "probe"}` request
 * through the existing run() - one bridge spawn, never a completion. The
 * catalog event rides out verbatim; the caller derives source and counts.
 */
export const probeBridge = async (account: Account): Promise<{ catalog: CatalogType | undefined }> => {
  let catalog: CatalogType | undefined
  await run(
    { type: "probe" },
    (event) => {
      if (event.type === "catalog") catalog = event
    },
    AbortSignal.timeout(30_000),
    account,
  )
  return { catalog }
}

/** The diagnostics log's stat: existence and size only - the content is never read. */
export const probeLog = async (path: string): Promise<LogProbe> => {
  try {
    const stats = await stat(path)
    return { exists: true, size: stats.size }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { exists: false }
      : { exists: false, cause: describe(error) }
  }
}

type Wiring = Required<StatusDeps>

const resolveDeps = (deps: StatusDeps): Wiring => ({
  accounts: deps.accounts ?? seam?.accounts ?? defaultAccounts,
  catalog: deps.catalog ?? seam?.catalog ?? defaultCatalog,
  connection: deps.connection ?? seam?.connection ?? defaultConnection,
  autoState: deps.autoState ?? seam?.autoState ?? readAutoState,
  usage: deps.usage ?? seam?.usage ?? usageRecord,
  auto: deps.auto ?? seam?.auto ?? defaultAuto,
  python: deps.python ?? seam?.python ?? defaultPython,
  managed: deps.managed ?? seam?.managed ?? defaultManaged,
  prices: deps.prices ?? seam?.prices ?? priceTable,
  now: deps.now ?? seam?.now ?? Date.now,
  probeVersion: deps.probeVersion ?? seam?.probeVersion ?? runtimeProbeVersion,
  store: deps.store ?? seam?.store ?? probeStore,
  backend: deps.backend ?? seam?.backend ?? probeBackend,
  bridge: deps.bridge ?? seam?.bridge ?? probeBridge,
  log: deps.log ?? seam?.log ?? probeLog,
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

/** Maps an already-parsed catalog onto the shared CatalogState (the bridge probe's yield). */
const catalogStateOf = (catalog: CatalogType): CatalogState => ({
  source: catalog.source,
  authenticated: catalog.models.filter((model) => model.authenticated).length,
  total: catalog.models.length,
  models: catalog.models.map((model) => ({ id: model.id, authenticated: model.authenticated })),
})

const HEADER =
  "opencode-mistral-vibe status: the command first runs the same budget refresh and usage-snapshot publish the refresh command runs (a zero-completion plan read, never a completion), then renders the snapshot sections from the plugin's in-memory state; the health sections run the zero-spend probes."
const REFRESH_HEADER =
  "opencode-mistral-vibe refresh: the refresh ran on demand; the summary below is the state after it."
const MODELS_HEADER =
  "opencode-mistral-vibe models: the per-account lists below come from the plugin's in-memory catalogs."
const PATHS_HEADER = "Paths (the dynamic ones - they move with the machine, the install and the account set):"
const MODELS_FOOTER =
  "/opencode-mistral-vibe:refresh fetches fresh catalogs; the auto route's union (the auto/ model namespace, present with 2+ accounts) spans exactly these per-account lists, authenticated entries only."
const NO_PRICE = "no price entry yet (a blank cost in OpenCode means the same - never free usage)"

const notProbed = (cause: string) => `not probed (the interpreter could not be resolved: ${cause})`

/** Collects the status snapshot AND the five zero-spend health probes; every read injectable, every failure captured, never thrown. */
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
            credentialsPath: account.credentials,
            sessionHome: accountHome(account.namespace),
            connected: await captureAsync(async () => (await merged.connection(account.id)) !== undefined),
            catalog: await readCatalogState(merged.catalog, account.id),
            auto: capture(() => merged.autoState(account.id)),
            usage: capture(() => merged.usage(account.id)),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  const python = await captureAsync(merged.python)
  const version = python.ok
    ? await captureAsync(() => merged.probeVersion(python.value))
    : { ok: false as const, cause: notProbed(python.cause) }
  const managed = capture(merged.managed)
  // The store and bridge probes derive their targets from the SAME accounts
  // read the snapshot used: no accounts, no probes (the sections render the
  // real cause instead - and nothing spawns).
  // The store and bridge probes derive their targets from the SAME accounts
  // read the snapshot used: no accounts, no probes (the sections render the
  // real cause instead - and nothing spawns). ALL-NAMED: every account probes
  // its OWN credential store, read straight off account.credentials.
  const storePath = (account: Account) => account.credentials
  const stores: Field<StoreSection[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            path: storePath(account),
            probe: await captureAsync(() => merged.store(storePath(account))),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  // The backend probe runs under ONE account's bridge environment
  // (environment(account) is required, all-named): the first account's. When
  // the accounts read failed or no accounts are configured there is no bridge
  // environment to probe - the section renders the real skip reason instead
  // of masking it behind an unrelated error.
  const backend: Field<BackendProbe> = await (async () => {
    if (!python.ok) return { ok: false as const, cause: notProbed(python.cause) }
    if (!accounts.ok) return { ok: false as const, cause: `not probed (the accounts read failed: ${accounts.cause})` }
    if (accounts.value.length === 0) return { ok: false as const, cause: "not probed (0 accounts configured)" }
    return captureAsync(() => merged.backend(python.value, accounts.value[0]))
  })()
  const bridges: Field<BridgeSection[]> = accounts.ok
    ? {
        ok: true,
        value: await Promise.all(
          accounts.value.map(async (account) => ({
            name: account.name,
            id: account.id,
            probe: await captureAsync(async () => {
              const { catalog } = await merged.bridge(account)
              if (!catalog) throw new Error("the probe completed but emitted no catalog")
              return catalogStateOf(catalog)
            }),
          })),
        ),
      }
    : { ok: false, cause: accounts.cause }
  const log = await captureAsync(() => merged.log(LOG_POINTERS.path))
  return {
    now: merged.now(),
    accounts: statusAccounts,
    runtime: {
      python,
      managed,
    },
    version,
    stores,
    backend,
    bridges,
    log,
  }
}

const formatDuration = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  // Above 24 hours the duration renders days plus hours (the minutes drop
  // when days render: 348h 58m -> 14d 12h); within 24 hours the exact
  // hours+minutes form stays.
  if (hours > 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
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

/**
 * The LAST failure cause beside the runtime store's failure count: the count
 * alone is structurally causeless (a successful fetch clears the active
 * budgetError), so the plugin-local usage record's lastError - which survives
 * successes - names the real cause. No recorded cause renders nothing
 * (nothing is invented); a failed read renders its real cause.
 */
const renderLastFailure = (usage: Field<Readonly<UsageAccountRecord> | undefined>): string => {
  if (!usage.ok) return ` (last failure: unknown (real cause: ${usage.cause}))`
  const last = usage.value?.lastError
  if (last === undefined) return ""
  return ` (last failure: ${last.message}${last.status !== undefined ? ` (status ${last.status})` : ""})`
}

const renderBudget = (
  auto: Field<Readonly<AutoAccountState>>,
  usage: Field<Readonly<UsageAccountRecord> | undefined>,
  now: number,
): string => {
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
    // The windows segment renders ONLY windows that add information beyond
    // the top-level budget: the payload's top-level figures commonly mirror
    // one window (the month repeating the top-level usage_percentage and
    // reset instant), which the base and reset clauses already rendered
    // once - a proven mirror is dropped, distinct windows render. The
    // top-level comparison figures are the budget's own reset instant and
    // the usage percentage recovered from the plugin-local usage record's
    // percentRemaining (the runtime store never keeps the percent); without
    // them nothing can be proven a mirror, so every window renders.
    const distinct = distinctWindows(budget.windows ?? [], {
      ...(usage.ok &&
        usage.value?.percentRemaining !== undefined && { usagePercentage: 100 - usage.value.percentRemaining }),
      ...(budget.resetAt !== undefined && budget.resetAt > 0 && { resetAt: budget.resetAt }),
    })
    const windows =
      distinct.length > 0 ? `; windows: ${distinct.map((window) => renderBudgetWindow(window, now)).join(", ")}` : ""
    const failures =
      state.budgetFailures > 0 ? `; ${state.budgetFailures} failed fetches so far${renderLastFailure(usage)}` : ""
    return `${base}${reset}${windows}${failures}`
  }
  if (state.budgetError) {
    const cause =
      state.budgetError.message +
      (state.budgetError.status !== undefined ? ` (status ${state.budgetError.status})` : "")
    return `unknown (real cause: ${cause})`
  }
  return "unknown (no budget was fetched yet)"
}

/** One budget window's figures, the name verbatim from the payload (never interpreted). */
const renderBudgetWindow = (window: BudgetWindow, now: number): string => {
  const resetAt =
    typeof window.resets_at === "number"
      ? window.resets_at
      : window.resets_at !== undefined
        ? Date.parse(window.resets_at)
        : undefined
  const reset = resetAt !== undefined && resetAt > now ? ` (resets in ${formatDuration(resetAt - now)})` : ""
  return `${window.name} ${window.usage_percentage.toFixed(2)}% used${reset}`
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

/**
 * The usage-limit state line: the API's own recorded sentence verbatim with
 * its status, the observation time and the hourly probe cadence (never
 * masked, never reworded); the plain none line without the state; the state
 * read's real failure inline when the read failed.
 */
const renderUsageLimit = (auto: Field<Readonly<AutoAccountState>>, now: number): string => {
  if (!auto.ok) return `unknown (real cause: ${auto.cause})`
  const limited = auto.value.usageLimited
  if (limited === undefined) return "none"
  return (
    `limited since ${new Date(limited.at).toISOString()} (real cause: ${limited.message} (status ${limited.status})); ` +
    `hourly probe in ${formatDuration(limited.nextProbeAt - now)} (${limited.probes} probes so far)`
  )
}

const renderStatusAccount = (account: StatusAccount, now: number): string[] => {
  const state = account.connected.ok
    ? account.connected.value
      ? "connected"
      : "not connected"
    : `connection status unavailable (real cause: ${account.connected.cause})`
  // The session's display identity email rides BESIDE the account name when
  // the usage record carries one (the budget event's identity claim; absent
  // for API-key credentials); without it the account name alone is the honest
  // label - the identity name never renders, nothing is invented.
  const email = account.usage.ok ? account.usage.value?.identity?.email : undefined
  const head =
    `Account "${account.name}" (${account.id})` +
    (email !== undefined && email !== "" ? ` [${email}]` : "") +
    `: ${state}`
  return [
    head,
    `  Models: ${renderModelsCount(account.catalog)}`,
    `  Budget: ${renderBudget(account.auto, account.usage, now)}`,
    `  Usage limit: ${renderUsageLimit(account.auto, now)}`,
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

/**
 * The Paths section: the consolidated view of the DYNAMIC paths - the ones
 * that move with the machine, the install and the account set (the resolved
 * interpreter, the managed runtime, each account's credential store and
 * per-account session home, the diagnostics log pointer). This replaces the
 * static auto-route paragraph the message used to close with: only dynamic
 * data rides the status, never documentation text. The interpreter's
 * resolution state stays in the Runtime line; this section is the
 * copy-pasteable path index, and every read failure renders its real cause.
 */
const renderPaths = (data: StatusData): string[] => {
  const interpreter = data.runtime.python.ok
    ? `  interpreter: ${data.runtime.python.value}`
    : `  interpreter: unknown (real cause: ${data.runtime.python.cause})`
  const managed = data.runtime.managed.ok
    ? data.runtime.managed.value
      ? `  managed runtime: ${data.runtime.managed.value}`
      : "  managed runtime: absent"
    : `  managed runtime: unknown (real cause: ${data.runtime.managed.cause})`
  const accounts = data.accounts.ok
    ? data.accounts.value.map(
        (account) =>
          `  ${account.name} (${account.id}): credential store ${account.credentialsPath}, ` +
          `session home ${account.sessionHome}`,
      )
    : [`  accounts: unavailable (real cause: ${data.accounts.cause})`]
  return [PATHS_HEADER, interpreter, managed, ...accounts, `  diagnostics log: ${LOG_POINTERS.path}`]
}

// --- the health sections (the doctor command's five probes, merged into the
// status message): each renders its state with its REAL cause - never masked,
// never thrown ---

// The gate line is DERIVED from the pinned runtime version (the same
// derivation the runtime's own gate uses) - never a second stale hardcode that
// a pin move could leave behind.
const GATE_LINE = `${REQUIRED_VIBE_VERSION.split(".").slice(0, 2).join(".")}.x`

const renderVersionGate = (version: Field<string | undefined>): string => {
  if (!version.ok) return `mistral-vibe version: unknown (real cause: ${version.cause})`
  if (version.value === undefined)
    return `mistral-vibe version: not installed (the pinned runtime is ${REQUIRED_VIBE_VERSION})`
  return isCompatible(version.value)
    ? `mistral-vibe version: ${version.value} (compatible with the pinned ${GATE_LINE} gate)`
    : `mistral-vibe version: ${version.value} (INCOMPATIBLE: the pinned gate accepts the ${GATE_LINE} line only, pinned ${REQUIRED_VIBE_VERSION})`
}

const renderStoreProbe = (probe: Field<StoreProbe>): string => {
  if (!probe.ok) return `unknown (real cause: ${probe.cause})`
  switch (probe.value.state) {
    case "exists-readable":
      return "exists-readable"
    case "exists-unparseable":
      return `exists-unparseable (real cause: ${probe.value.cause})`
    case "missing":
      return "missing"
    case "unreadable":
      return `unreadable (real cause: ${probe.value.cause})`
  }
}

const renderStoreSection = (section: StoreSection): string =>
  `${section.name} (${section.id}): store ${section.path} ${renderStoreProbe(section.probe)}`

const renderBridgeProbe = (probe: Field<CatalogState>): string =>
  probe.ok
    ? `probe ok: catalog ${probe.value.source ?? "not recorded"}, ${probe.value.authenticated}/${probe.value.total} models authenticated`
    : `probe failed: ${probe.cause}`

const renderBridgeSection = (section: BridgeSection): string =>
  `${section.name} (${section.id}): ${renderBridgeProbe(section.probe)}`

const rotations = Array.from({ length: LOG_POINTERS.rotations }, (_, index) => `.${index + 1}`).join("/")
const capNote = `(cap ${LOG_POINTERS.maxBytes} bytes, rotations ${rotations} with the oldest dropped)`

const renderLog = (log: Field<LogProbe>): string => {
  if (!log.ok) return `${LOG_POINTERS.path}: stat failed (real cause: ${log.cause})`
  if (!log.value.exists) return `${LOG_POINTERS.path}: absent (no diagnostics written yet; ${capNote.slice(1, -1)})`
  return `${LOG_POINTERS.path}: present, ${log.value.size} bytes ${capNote}`
}

// The clear zero-state line: absent or empty accounts is a valid, visible
// state - it never hides behind a default account, it says what to do next.
const EMPTY_ACCOUNTS_LINE = "Accounts: 0 accounts configured - add one with /opencode-mistral-vibe:accounts add <name>"

/** Assembles the ONE status message: header, accounts, catalog sources, runtime line, the five health sections, footer. */
export function buildStatusMessage(data: StatusData): string {
  const lines: string[] = [HEADER, ""]
  if (!data.accounts.ok) {
    lines.push(`Accounts: unavailable (real cause: ${data.accounts.cause})`)
    lines.push(`Catalog sources: unavailable (real cause: ${data.accounts.cause})`)
  } else if (data.accounts.value.length === 0) {
    lines.push(EMPTY_ACCOUNTS_LINE)
    lines.push("Catalog sources: none (0 accounts configured)")
  } else {
    lines.push("Accounts:", ...data.accounts.value.map((account) => renderStatusAccount(account, data.now)).flat())
    lines.push("")
    lines.push("Catalog sources:", ...data.accounts.value.map(renderCatalogSource))
  }
  lines.push("")
  lines.push(renderRuntime(data.runtime))
  lines.push("")
  // The Paths section replaces the static auto-route paragraph: the dynamic,
  // machine- and account-specific paths (never documentation text).
  lines.push(...renderPaths(data))
  lines.push("")
  lines.push("Version gate:", renderVersionGate(data.version))
  lines.push("")
  lines.push(
    "Credential stores (existence and JSON readability only - the content is never read or shown):",
    ...(data.stores.ok
      ? data.stores.value.map(renderStoreSection)
      : [`unavailable (real cause: ${data.stores.cause})`]),
  )
  lines.push("")
  lines.push(
    "Keyring backend (module import only - no store is opened):",
    data.backend.ok
      ? data.backend.value.ok
        ? `vibe_file_keyring under ${data.runtime.python.ok ? data.runtime.python.value : ""}: loadable`
        : `vibe_file_keyring under ${data.runtime.python.ok ? data.runtime.python.value : ""}: failed (real cause: ${data.backend.value.cause})`
      : `vibe_file_keyring: unknown (real cause: ${data.backend.cause})`,
  )
  lines.push("")
  lines.push(
    "Bridge probes (one zero-spend probe request per account - never a completion):",
    ...(data.bridges.ok
      ? data.bridges.value.map(renderBridgeSection)
      : [`unavailable (real cause: ${data.bridges.cause})`]),
  )
  lines.push("")
  lines.push("Diagnostics log (stat only - the content is never read):", renderLog(data.log))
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
  return { now: merged.now(), auto, accounts: refreshAccounts }
}

const renderBudgetState = (auto: Field<Readonly<AutoAccountState>>, now: number): string => {
  if (!auto.ok) return `budget: unknown (real cause: ${auto.cause})`
  const state = auto.value
  // The usage-limited state renders FIRST: it is the truth about serving, and
  // a fresh budget figure (the very thing the ping-pong bug fed on) must
  // never mask a newer limited state. The API's own recorded sentence rides
  // verbatim with its status and the hourly probe cadence.
  if (state.usageLimited) {
    const cause = `${state.usageLimited.message} (status ${state.usageLimited.status})`
    return `usage limit: limited (real cause: ${cause}, hourly probe in ${formatDuration(state.usageLimited.nextProbeAt - now)})`
  }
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

const renderRefreshAccount = (account: RefreshAccount, now: number): string => {
  const catalog = account.catalog.ok
    ? `catalog ${account.catalog.value.source ?? "not recorded"}, ${account.catalog.value.authenticated}/${account.catalog.value.total} models authenticated`
    : `catalog: unknown (real cause: ${account.catalog.cause})`
  return `Account "${account.name}" (${account.id}): ${catalog}, ${renderBudgetState(account.auto, now)}`
}

/** Assembles the ONE refresh summary: header, per-account lines, the budget-refresh line. */
export function buildRefreshMessage(data: RefreshData): string {
  const lines: string[] = [REFRESH_HEADER, ""]
  if (!data.accounts.ok) lines.push(`Accounts: unavailable (real cause: ${data.accounts.cause})`)
  else if (data.accounts.value.length === 0)
    lines.push("Accounts: 0 accounts configured - add one with /opencode-mistral-vibe:accounts add <name>")
  else lines.push(...data.accounts.value.map((account) => renderRefreshAccount(account, data.now)))
  lines.push("")
  lines.push(
    data.auto.ok
      ? data.auto.value
        ? "Budget refresh: ran (the same fetch the 5-minute auto cadence uses)."
        : "Budget refresh: ran (the same fetch the 5-minute cadence uses for every account)."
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
  else if (data.accounts.value.length === 0)
    lines.push("Accounts: 0 accounts configured - add one with /opencode-mistral-vibe:accounts add <name>")
  else lines.push(...data.accounts.value.map((account) => renderModelsAccount(account, data.prices)).flat())
  lines.push("")
  lines.push(MODELS_FOOTER)
  return lines.join("\n")
}
