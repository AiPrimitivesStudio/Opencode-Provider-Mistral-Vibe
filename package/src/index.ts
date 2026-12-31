import { Credential, Model, Plugin, Provider } from "@opencode/plugin"
import { stat } from "node:fs/promises"
import { Schema } from "effect"
import {
  BUDGET_TTL_MS,
  autoState,
  createAutoRouter,
  recordBudget,
  resetAutoState,
  type BudgetFetch,
} from "@aiprimitivesstudio/mistral-vibe-runtime/auto"
import { PACKAGE, VibeModel } from "./model.js"
import {
  accountSlug,
  namespacedModelId,
  parseModelRef,
  resolveConfig,
  validateNewAccountName,
  type Account,
} from "@aiprimitivesstudio/mistral-vibe-runtime/config"
import {
  buildAddInstruction,
  buildAddedConfirmation,
  buildRemoveInstruction,
  buildRemovedConfirmation,
  buildRenameInstruction,
  buildRenamedConfirmation,
  parseAccountsArg,
  validateRename,
  type CopyLoginOutcome,
} from "./configux.js"
import { renameCredentialStore, stageAccountsWrite } from "./accountsedit.js"
import { Catalog, type Event } from "@aiprimitivesstudio/mistral-vibe-runtime/protocol"
import {
  configure as configureProcess,
  ensureRuntime,
  resolvePython,
  run,
  shutdown,
  vibeLoginHint,
} from "@aiprimitivesstudio/mistral-vibe-runtime/process"
import {
  configure as configureRuntime,
  managedRuntime,
  runtimeBase,
} from "@aiprimitivesstudio/mistral-vibe-runtime/runtime"
import { checkForUpdates, versionReport } from "./update.js"
import {
  clearDeath,
  isCredentialDeath,
  recordDeath,
  type CredentialDeathState,
  type CredentialDeps,
} from "./credential.js"
import {
  copyOriginalStoreOnce,
  ensureSealingKey,
  onboardLogin,
} from "@aiprimitivesstudio/mistral-vibe-runtime/accounts"
import { buildReportMessage, collectReport, type AccountReport, type Field } from "./report.js"
import { buildHelpMessage } from "./help.js"
import {
  buildModelsMessage,
  buildRefreshMessage,
  buildStatusMessage,
  collectModels,
  collectRefresh,
  collectStatus,
} from "./status.js"
import { offered } from "@aiprimitivesstudio/mistral-vibe-runtime/efforts"
import { priceFor, recordCatalogPrices, _resetPrices } from "./prices.js"
import {
  USAGE_RPC,
  buildUsageSnapshot,
  percentRemaining,
  recordUsage,
  recordUsageError,
  resetUsageStore,
  toggleVisible,
  usageRecord,
  type UsageSnapshot,
} from "./usage.js"

const apiCost = (modelID: string): Model.Cost[] => {
  // Live price fetched by the bridge with the catalog; no static table, so
  // the reported cost can never drift from the published prices. A model
  // without a fetched price reports no cost (blank - never "free").
  const price = priceFor(modelID)
  if (!price) return []
  return [
    Schema.decodeSync(Model.Cost)({
      input: price.input,
      output: price.output,
      cache: { read: price.cache.read, write: price.cache.write },
    }),
  ]
}

// --- the periodic catalog refresh -------------------------------------------

/** How often every account's catalog refreshes in the background. */
export const CATALOG_REFRESH_MS = 30 * 60 * 1000

/** The handle the catalog-tick registrar returns; teardown clears it. */
export interface CatalogTickTimer {
  /** Production intervals never hold the process open. */
  unref: () => void
  /** Stops the interval (teardown). */
  clear: () => void
}

/** Registers the periodic catalog refresh. */
export type CatalogTickRegistrar = (callback: () => void, ms: number) => CatalogTickTimer

const intervalRegistrar: CatalogTickRegistrar = (callback, ms) => {
  const timer = setInterval(callback, ms)
  return { unref: () => timer.unref(), clear: () => clearInterval(timer) }
}

// Test seam (mirrors _setLatestFetcher on update.ts): unit tests substitute a
// registrar that hands them the tick callback to trigger manually. `undefined`
// restores the production interval.
let catalogTick: CatalogTickRegistrar = intervalRegistrar
export function _setCatalogTick(substitute: CatalogTickRegistrar | undefined): void {
  catalogTick = substitute ?? intervalRegistrar
}

/**
 * The split-store repair the refresh runs before every probe: an account store
 * that carries sealed OIDC tokens must also carry the key that sealed them,
 * otherwise Vibe's unseal answers None and the catalog silently collapses to
 * one unauthenticated model. The runtime's ensureSealingKey copies ONLY the
 * missing key entry in (read-only source, atomic write); an already-whole
 * store is left untouched.
 */
const defaultSealHeal = (target: string) => ensureSealingKey(target)

// Test seam (the _set* pattern): the repair reads and writes real stores under
// ~/.vibe, so the unit suite substitutes it. `undefined` restores production.
let sealHeal: (target: string) => Promise<unknown> = defaultSealHeal
export function _setSealHeal(substitute: ((target: string) => Promise<unknown>) | undefined): void {
  sealHeal = substitute ?? defaultSealHeal
}

// A per-read Field capture for the report command: every read failure is kept
// with its REAL cause and rendered inline by the draft (never masked, never
// thrown) - the same contract the report module itself follows.
const captureField = async <T>(read: () => Promise<T>): Promise<Field<T>> => {
  try {
    return { ok: true, value: await read() }
  } catch (error) {
    return { ok: false, cause: error instanceof Error ? error.message : String(error) }
  }
}

// --- the /connect card as a real OAuth login (connect.md decision) ---------

/** How long the sign-in driver has to report its AUTH_URL before the flow fails honestly. */
export const AUTH_URL_WAIT_MS = 60_000

/** The oauth credential's re-verification window: opencode calls refresh, which re-stats the store. */
export const CREDENTIAL_RENEW_MS = 60 * 60 * 1000

const defaultStoreProbe = async (path: string): Promise<boolean> => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

let storeProbe: (path: string) => Promise<boolean> = defaultStoreProbe

/** Test seam: substitute the store-existence probe (undefined restores production). */
export function _setStoreProbe(fn: ((path: string) => Promise<boolean>) | undefined) {
  storeProbe = fn ?? defaultStoreProbe
}

/**
 * The card's REAL oauth flow (never the `external` method, which records a
 * fresh credential row per /connect click - the "Alpha 2"/"Alpha 3" stacking
 * - and cannot sign anyone in). It launches the shipped headless OIDC driver
 * (the same one `/opencode-mistral-vibe:accounts login` runs), relays the
 * driver's AUTH_URL as the flow URL, and settles the authorization's callback
 * when the account's store lands the credential. The real cause of any
 * failure surfaces unmasked: the driver's own output, a launch that exits
 * before reporting a URL, or the AUTH_URL bound.
 */
async function authorizeVibeLogin(account: Account) {
  let settleUrl: (url: string) => void = () => {}
  const url = new Promise<string>((resolve) => {
    settleUrl = resolve
  })
  const completion = onboardLogin(account, { onAuthUrl: (value) => settleUrl(value) })
  // The driver's failure must win the race: a rejected launch would otherwise
  // wait out the AUTH_URL bound with no cause shown. The loser of the race is
  // silenced so it can never surface as an unhandled rejection.
  const failed = completion.then(
    () => {
      throw new Error(
        `The Vibe sign-in driver for "${account.name}" exited before reporting its authorization URL. ` +
          `Check the plugin's diagnostics log at ~/.vibe/opencode-mistral-vibe-errors.log.`,
      )
    },
    (error: unknown) => {
      throw error
    },
  )
  failed.catch(() => {})
  const bound = new Promise<never>((_, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(
            `The Vibe sign-in driver for "${account.name}" did not report its authorization URL within ` +
              `${AUTH_URL_WAIT_MS / 1000}s. Check the plugin's diagnostics log at ~/.vibe/opencode-mistral-vibe-errors.log.`,
          ),
        ),
      AUTH_URL_WAIT_MS,
    )
    timer.unref?.()
  })
  const authUrl = await Promise.race([url, failed, bound])
  return {
    url: authUrl,
    instructions: `Sign in with the Mistral account for "${account.name}". The plugin stores the credential at ${account.credentials}.`,
    mode: "auto" as const,
    callback: completion.then((result) => {
      if (result.status !== "completed")
        throw new Error(
          `The Vibe sign-in for "${account.name}" did not complete before the deadline; sign in again from ` +
            `/connect or /opencode-mistral-vibe:accounts login ${account.name}.`,
        )
      // The credential value is a POINTER, never the secret: the real OIDC
      // tokens live sealed in the account's keyring store and the bridge reads
      // them per request. opencode keeps ONE oauth row per integration.
      const credential: Credential.OAuth = {
        type: "oauth",
        methodID: "vibe-login" as Credential.OAuth["methodID"],
        refresh: `vibe-keyring:${account.namespace}`,
        access: "vibe-oidc",
        expires: Date.now() + CREDENTIAL_RENEW_MS,
        metadata: { account: account.name, store: account.credentials },
      }
      return credential
    }),
  }
}

export default Plugin.define({
  id: "opencode.provider.mistral-vibe",
  async setup(ctx) {
    if (ctx.location.workspaceID !== undefined) return
    // Wipe any auto state a previous plugin instance left behind (budgets,
    // 429 cooldowns, in-flight budget fetches): a reload starts clean.
    resetAutoState()
    // Same for the plugin-local usage figures: the next setup fetch
    // repopulates them, so a reload never renders a previous config's data.
    resetUsageStore()
    // Same for the live price store: it is re-seeded from the persisted
    // catalogs below and refreshed with every catalog probe.
    _resetPrices()
    // opencode.json plugin options are the ONLY configuration path: resolve
    // once from context.options and thread explicitly into the modules.
    // (Test seams such as the bridge script stay injection-only.)
    const config = resolveConfig(ctx.options)
    configureProcess({ config })
    configureRuntime({ config })
    // The shared credential-death store (key "credential-death"): per-account
    // entries ({ id, name, at, lastNotifiedAt }) keyed by account id. The
    // probe failures that are credential deaths record here, the healthy
    // probes clear, and the TUI/GUI parts read it to show the reauth toast.
    const credentialDeps: CredentialDeps = {
      read: async (accountId) => {
        const stored = (await ctx.storage.get("credential-death")) as Record<string, CredentialDeathState> | undefined
        return stored?.[accountId]
      },
      write: async (accountId, state) => {
        const stored =
          ((await ctx.storage.get("credential-death")) as Record<string, CredentialDeathState> | undefined) ?? {}
        if (state === undefined) delete stored[accountId]
        else stored[accountId] = state
        await ctx.storage.set("credential-death", stored)
      },
    }
    const abort = new AbortController()
    // Multi-account: every account is its own model namespace inside the ONE
    // provider, with its own catalog (scoped storage key), /connect card and
    // bridge executor. The runtime bootstrap and the update check stay
    // package-level (shared).
    const catalogs = new Map<string, Catalog>()
    for (const account of config.accounts) {
      const saved = Catalog.safeParse(await ctx.storage.get(`catalog:${account.id}`))
      catalogs.set(account.id, saved.success ? saved.data : { type: "catalog", version: "", models: [] })
    }
    // Seed the live price store from the persisted catalogs (each carries the
    // prices the bridge fetched when it was stored) before any provider
    // registration reads apiCost().
    for (const catalog of catalogs.values()) recordCatalogPrices(catalog)
    // The per-model registration mapping, shared by every account namespace
    // inside the ONE provider. `registered.id` becomes BOTH the model id and
    // the modelID opencode routes (Model.Info.default sets both); the label
    // disambiguates the account, while cost, effort filtering and prices keep
    // keying on the RAW catalog id - nothing below the registration ever sees
    // a namespaced id.
    const modelInfo = (
      providerId: Provider.ID,
      model: Catalog["models"][number],
      registered: { id: string; label?: string },
    ) => ({
      ...Model.Info.default(providerId, Model.ID.make(registered.id)),
      name: registered.label ?? model.name,
      enabled: model.hidden !== true,
      limit: { context: model.context, output: model.output },
      capabilities: { tools: true, input: model.images ? ["text", "image"] : ["text"], output: ["text"] },
      variants: model.efforts
        .filter((effort) => offered(model.id, effort))
        .map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
      // Vibe bills the workspace balance / abo credits at the official Mistral API rates,
      // so report those instead of hiding costs.
      cost: apiCost(model.id),
    })
    await ctx.provider.transform((editor) => {
      // ONE provider (the settled v2.0.0 design): accounts live inside it as
      // model-id namespaces - every account under `<slug>/<model>` (all-named:
      // no account is ever unprefixed), the derived auto route under
      // `auto/<model>`. opencode splits a model reference at the FIRST slash
      // (the provider boundary), so these are ordinary model ids of this one
      // provider; the single hook below parses them back.
      const id = Provider.ID.make("mistral-vibe")
      const models: ReturnType<typeof modelInfo>[] = []
      for (const account of config.accounts) {
        const catalog = catalogs.get(account.id)
        if (!catalog) continue
        for (const model of catalog.models) {
          models.push(
            modelInfo(id, model, {
              id: namespacedModelId(account, model.id),
              // Every account labels its models with its name: no account is
              // special, so there is no unlabeled case anywhere.
              label: `${model.name} (${account.name})`,
            }),
          )
        }
      }
      if (config.auto) {
        // The derived auto route: the deduped UNION of every account's
        // catalog in config order, authenticated entries only - recomputed on
        // every reload (no separate storage). It owns no credential; the hook
        // routes each auto/ request through the account the auto router
        // selects.
        const seen = new Set<string>()
        for (const account of config.accounts) {
          for (const model of catalogs.get(account.id)?.models ?? []) {
            if (model.authenticated !== true || seen.has(model.id)) continue
            seen.add(model.id)
            models.push(
              modelInfo(id, model, { id: `${config.auto.namespace}/${model.id}`, label: `${model.name} (Auto)` }),
            )
          }
        }
      }
      editor.add({
        info: { ...Provider.Info.empty(id), name: "Mistral Vibe", package: `aisdk:${PACKAGE}` },
        models,
      })
    })
    await ctx.integration.transform((editor) => {
      for (const account of config.accounts) {
        editor.update(account.id, (integration) => {
          // The card reads as an ACCOUNT of the one Mistral Vibe provider:
          // one provider, N accounts, never N providers.
          integration.name = `Mistral Vibe · ${account.name}`
        })
        editor.method.update({
          integrationID: account.id,
          method: {
            id: "vibe-login",
            type: "oauth",
            label: `Sign in to Mistral Vibe (${account.name})`,
          },
          authorize: () => authorizeVibeLogin(account),
          refresh: async (credential) => {
            if (!(await storeProbe(account.credentials)))
              throw new Error(
                `The Vibe credential store for "${account.name}" is missing (${account.credentials}). ` +
                  `Sign in again with /opencode-mistral-vibe:accounts login ${account.name}.`,
              )
            return { ...credential, expires: Date.now() + CREDENTIAL_RENEW_MS }
          },
          label: () => account.name,
        })
      }
    })
    // The derived auto route's router, built below when config.auto is set
    // (2+ resolved accounts); the single hook reads it through this binding.
    let autoRouter: ReturnType<typeof createAutoRouter> | undefined
    // ONE sdk hook scoped to the single provider: the incoming model id
    // parses into the account that serves it (every account under its own
    // namespace, the auto route under "auto/") and VibeModel gets the RAW catalog id with the executor bound to the
    // routed account's bridge (the same seam the tests use). Nothing below
    // this hook - bridge, model, prices, efforts - ever sees a namespaced
    // id.
    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== PACKAGE) return
        event.sdk = {
          languageModel: (model: string) => {
            const route = parseModelRef(model, config.accounts, config.auto)
            if (route.kind === "auto")
              // parseModelRef answers kind "auto" only when config.auto is
              // set, and the router below is built under that same condition
              // during this setup - the non-null assertion is that invariant.
              return new VibeModel(route.rawId, (request, emit, signal) =>
                autoRouter!.select(route.rawId).then((account) => run(request, emit, signal, account)),
              )
            return new VibeModel(route.rawId, (request, emit, signal) => run(request, emit, signal, route.account))
          },
        }
      },
      { providerID: "mistral-vibe" },
    )
    const doRefresh = async (account: Account) => {
      const connection = await ctx.integration.connection.active(account.id)
      if (!connection) return
      // Repair the account's store BEFORE the probe: a store that carries
      // sealed tokens without the key that sealed them unseals to None, and
      // the probe would collapse to one unauthenticated model with no cause
      // shown. The repair's own failure (an unreadable store) is reported
      // verbatim, with the way out, and skips the probe - a probe against a
      // store that could not be repaired would only restate the symptom.
      const repair = await sealHeal(account.credentials).then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      if (abort.signal.aborted) return
      if (repair !== undefined) {
        await ctx.integration.connection.status({
          integrationID: account.id,
          connection,
          status: {
            status: "needs_auth",
            message:
              `The credential store for "${account.name}" could not be repaired: ${repair} ` +
              `Sign in again with /opencode-mistral-vibe:accounts login ${account.name}.`,
          },
        })
        return
      }
      const problem = await run(
        { type: "probe" },
        (event) => {
          if (event.type === "catalog") {
            catalogs.set(account.id, event)
            // Record the freshly fetched prices BEFORE the provider reload
            // below rebuilds modelInfo, so the new costs land in the same
            // reload. Models without a price keep their last-good entry.
            recordCatalogPrices(event)
          }
        },
        AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
        account,
      ).then(
        () =>
          catalogs.get(account.id)?.models.some((model) => model.authenticated)
            ? undefined
            : `Mistral Vibe is not logged in. Run ${vibeLoginHint(account)} in OpenCode - it signs in and stores the login this plugin reads - then reconnect ${account.name}.`,
        async (error: unknown) => {
          const message = error instanceof Error ? error.message : "Mistral Vibe could not be checked"
          // A credential death (the account needs re-authentication) is
          // recorded BEFORE the needs_auth status lands, so the TUI/GUI
          // toast surfaces the death the moment the status does.
          if (isCredentialDeath(error)) await recordDeath(credentialDeps, account.id, account.name, Date.now())
          return message
        },
      )
      if (abort.signal.aborted) return
      // A healthy probe means the credential recovered: clear any recorded
      // death (the toast must never fire again for a dead-then-recovered
      // credential).
      if (problem === undefined) await clearDeath(credentialDeps, account.id)
      const catalog = catalogs.get(account.id)
      if (!catalog) return
      await ctx.storage.set(`catalog:${account.id}`, catalog)
      await ctx.provider.reload()
      await ctx.integration.connection.status({
        integrationID: account.id,
        connection,
        status: problem ? { status: "needs_auth", message: problem } : undefined,
      })
    }
    // Refresh runs are serialized PER ACCOUNT: a switch event during startup
    // would otherwise run a second probe concurrently and a stale result
    // could overwrite a fresher one. Each run's failure surfaces through its
    // own promise; each account's chain never rejects so later switches are
    // not poisoned.
    const refreshQueues = new Map<string, Promise<void>>(
      config.accounts.map((account) => [account.id, Promise.resolve()]),
    )
    const refresh = (account: Account) => {
      const attempt = refreshQueues.get(account.id)!.then(() => doRefresh(account))
      refreshQueues.set(
        account.id,
        attempt.then(
          () => undefined,
          () => undefined,
        ),
      )
      return attempt
    }
    // The fallback paragraph when the programmatic config edit (accountsedit)
    // fails: the agent-steer instruction, plus the REAL cause inline - the
    // fail-safe path, never masked.
    const editFailed = (instruction: string, cause: string) =>
      `${instruction}\n\nThe automatic config edit could not be applied: ${cause} - apply the edit above yourself.`
    // The guided login's launch + confirmations - the accounts command's one
    // action besides the --copy-login original-store copy (the login verb, and
    // the add verb which launches the sign-in for the derived draft account).
    // onboardLogin launches the SHIPPED HEADLESS OIDC driver with the
    // file-keyring environment, relays the driver's AUTH_URL the moment it is
    // reported, polls until the account's store changed, and never touches
    // anything else; every outcome confirms in the session, with the driver's
    // real captured output on failure.
    const confirmLogin = (account: Account, steer: (text: string) => Promise<unknown>) => {
      void onboardLogin(account, {
        // The driver reports its authorization URL within seconds: relay it
        // immediately - the user can click it when no browser opens.
        onAuthUrl: (url) => {
          void steer(
            `The browser is opening for the "${account.name}" sign-in. ` +
              `If it did not open by itself, open this URL and sign in there: ${url}`,
          )
        },
      }).then(
        async (result) => {
          if (result.status === "completed") {
            await steer(
              `Account "${account.name}" added - its credential is at ${account.credentials}. ` +
                `Reconnect "${account.name}" in /connect to load its models.`,
            )
            await refresh(account)
          } else {
            await steer(
              `Timed out waiting for the login for "${account.name}". Nothing was changed - your current login was never touched. ` +
                `Run /opencode-mistral-vibe:accounts login ${account.name} again when ready.`,
            )
          }
        },
        (error: unknown) => {
          void steer(
            `The onboarding for "${account.name}" failed: ${
              error instanceof Error ? error.message : String(error)
            }. Nothing was changed.`,
          )
        },
      )
    }
    // Refresh EVERY account's catalog - the path shared by the 30-minute tick
    // and the auto router's refresh-on-missing-model retry: allSettled,
    // non-blocking, every failure logged with its real cause, every success
    // reloading the provider registration (so new models appear - in every
    // account namespace and the auto union alike - without a restart).
    const refreshAllCatalogs = async () => {
      const results = await Promise.allSettled(config.accounts.map((account) => refresh(account)))
      for (const result of results) {
        if (result.status === "rejected")
          console.error(
            "Mistral Vibe catalog refresh failed",
            result.reason instanceof Error ? result.reason.message : String(result.reason),
          )
      }
    }
    // The budget fetch, extracted from the auto-only block (design D1 item
    // (1)): the round-trip and the mapping are VERBATIM - one zero-completion
    // bridge run per account with the account's own credential environment
    // and the 10-second timeout, remaining computed from the top-level
    // figures, reset_at parsed from either wire form, windows verbatim. The
    // event's own usage_percentage and currency ride alongside the mapped
    // BudgetFetch: they are the two payload figures the mapped shape never
    // carried, and the wrapper below records them plugin-side.
    const fetchBudgetViaBridge = async (
      account: Account,
    ): Promise<{
      budget: BudgetFetch
      usagePercentage: number
      currency?: string
      initialBudget: number
      identity?: { email?: string; name?: string }
    }> => {
      let budget: Extract<Event, { type: "budget" }> | undefined
      await run(
        { type: "budget" },
        (event) => {
          if (event.type === "budget") budget = event
        },
        AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
        account,
      )
      if (!budget) throw new Error(`The Mistral Vibe bridge returned no budget for account "${account.id}"`)
      return {
        budget: {
          remaining: Math.max(0, budget.initial_budget * (1 - budget.usage_percentage / 100)),
          // reset_at is informational only, never a selection input.
          resetAt:
            typeof budget.reset_at === "number"
              ? budget.reset_at
              : typeof budget.reset_at === "string"
                ? Date.parse(budget.reset_at)
                : 0,
          // The payload's per-window figures ride through verbatim (names
          // never interpreted, nothing dropped): the auto route's usage-limit
          // probe and the status surfaces read them; the remaining
          // computation above stays the top-level one.
          ...(budget.windows !== undefined && { windows: budget.windows }),
        },
        usagePercentage: budget.usage_percentage,
        ...(budget.currency !== undefined && { currency: budget.currency }),
        // The plan's allowance: the aggregate percent's denominator, mapped
        // verbatim from the payload's own initial_budget.
        initialBudget: budget.initial_budget,
        // The session's display identity (email/name from the ID token's
        // claims): display data only, mapped verbatim, absent for API-key
        // credentials.
        ...(budget.identity !== undefined && { identity: budget.identity }),
      }
    }
    // The fetchUsage wrapper: every budget fetch - the router's and the
    // refresher's - rides this one seam. On success it records the display
    // figures into the plugin-local store (the percent is the one field the
    // runtime store never keeps, computed from the event's own
    // usage_percentage); on failure it records the real cause and RETHROWS,
    // so every existing consumer's error handling is byte-identical.
    // BudgetFetch's shape and values are unchanged, so the router's inputs
    // are unchanged.
    const fetchUsage = async (account: Account): Promise<BudgetFetch> => {
      try {
        const fetched = await fetchBudgetViaBridge(account)
        recordUsage(account, {
          percentRemaining: percentRemaining(fetched.usagePercentage),
          remaining: fetched.budget.remaining,
          ...(fetched.currency !== undefined && { currency: fetched.currency }),
          initialBudget: fetched.initialBudget,
          ...(fetched.identity !== undefined && { identity: fetched.identity }),
          ...(fetched.budget.resetAt !== undefined && { resetAt: fetched.budget.resetAt }),
          fetchedAt: Date.now(),
          ...(fetched.budget.windows !== undefined && { windows: fetched.budget.windows }),
        })
        return fetched.budget
      } catch (error) {
        recordUsageError(account.id, error)
        throw error
      }
    }
    // The derived auto route's router: the single hook above routes each
    // auto/ request through this router (budget-ranked, 429-aware), which
    // runs it on the selected account's own bridge environment - the
    // account's prewarmed pool serves it unchanged.
    // The budget refresh, exposed to the on-demand refresh command: under the
    // auto route EXACTLY the router's refresh (it keeps owning the TTL filter,
    // the hourly usage-limit probes and every selection input); without it the
    // same fetch round-trip runs for EVERY configured account and records
    // into the same runtime store through the runtime's exported
    // recordBudget - one store of truth for remaining and errors across
    // configs, the figures and the real causes recorded plugin-side.
    let refreshBudgets: () => Promise<void>
    if (config.auto) {
      autoRouter = createAutoRouter({
        accounts: config.accounts,
        // The catalogs map is seeded for every configured account at setup,
        // so the lookup cannot miss.
        hasModel: (accountId, modelId) =>
          catalogs.get(accountId)!.models.some((model) => model.id === modelId && model.authenticated === true),
        fetchBudget: fetchUsage,
        refreshCatalogs: refreshAllCatalogs,
      })
      const router = autoRouter
      refreshBudgets = () => router.refreshBudgets()
    } else {
      // The non-auto refresher: Promise.allSettled with a per-account
      // try/catch keeps serving running regardless, every failure recorded
      // with its real cause (the wrapper already recorded it verbatim).
      refreshBudgets = async () => {
        await Promise.allSettled(
          config.accounts.map(async (account) => {
            try {
              recordBudget(account.id, await fetchUsage(account))
            } catch {
              // The error is already recorded verbatim by the wrapper.
            }
          }),
        )
      }
    }
    // The usage RPC port (design D1 items (3) and (4)): the method always
    // serves the fresh build from the live stores; at COLD START (no fetch
    // completed yet for this instance, every account still pending) it serves
    // the DURABLE usage-snapshot copy written by the last publish (it carries
    // its own generatedAt so the surfaces can render its age honestly); with
    // no durable copy either, the honest all-pending snapshot is the answer.
    // The TUI never reads server storage as a live store: the durable write
    // is only this fallback, served THROUGH the method.
    const usageRpc = await ctx.rpc.register(USAGE_RPC, {
      snapshot: async () => {
        const built = buildUsageSnapshot({
          accounts: config.accounts,
          readUsage: usageRecord,
          readRuntimeState: autoState,
          auto: config.auto !== undefined,
          now: Date.now(),
        })
        const empty = built.accounts.every(
          (account) =>
            account.percentRemaining === undefined && account.error === undefined && account.usageLimited === undefined,
        )
        if (!empty) return built
        const stored = (await ctx.storage.get("usage-snapshot")) as UsageSnapshot | undefined
        return stored ?? built
      },
    })
    // Publish the usage snapshot after every plugin-owned budget refresh: the
    // durable storage copy FIRST (the cold-start fallback above), then the
    // updated event. Publication honestly does NOT ride the router's internal
    // lazy invocations: the interval publishes at the same 5-minute cadence
    // regardless, and the method always serves the live store, so a pull
    // never goes stale.
    const publishSnapshot = async () => {
      const snapshot = buildUsageSnapshot({
        accounts: config.accounts,
        readUsage: usageRecord,
        readRuntimeState: autoState,
        auto: config.auto !== undefined,
        now: Date.now(),
      })
      await ctx.storage.set("usage-snapshot", snapshot)
      await usageRpc?.events.emit("updated", snapshot)
    }
    // The refresh-then-publish path shared by the setup fetch and the
    // interval tick. A publish failure logs its real cause and never breaks
    // the cadence (the refreshes themselves never reject: both refreshers
    // settle all their accounts).
    const refreshAndPublish = async () => {
      await refreshBudgets()
      await publishSnapshot().catch((error: unknown) => {
        console.error(
          "Mistral Vibe usage snapshot publish failed",
          error instanceof Error ? error.message : String(error),
        )
      })
    }
    // Budget cadence: one fetch at setup (fire-and-forget) and a refresh
    // every 5 minutes, for every configured account (auto or not); each round
    // publishes the usage snapshot. Failures are recorded with their real
    // cause and serving continues regardless.
    void refreshAndPublish()
    const budgetTimer = setInterval(() => void refreshAndPublish(), BUDGET_TTL_MS)
    budgetTimer.unref()
    const events = (async () => {
      for await (const event of ctx.event.subscribe({ types: ["credential.switched"], signal: abort.signal })) {
        if (event.type !== "credential.switched") continue
        const account = config.accounts.find((entry) => entry.id === event.data.integrationID)
        if (account) await refresh(account)
      }
    })().catch((error: unknown) => {
      if (!abort.signal.aborted)
        // Log the real cause, not just the error class: a storage failure and
        // an AbortError must be distinguishable in the server log.
        console.error("Mistral Vibe refresh failed", error instanceof Error ? error.message : String(error))
    })
    // The startup refresh is FIRE-AND-FORGET (the connect-startup fix):
    // setup() settles from the storage-backed catalogs within seconds -
    // opencode exposes nothing until it does, so a stalled or slow bridge
    // probe must never keep the plugin invisible. refresh() keeps the
    // per-account serialization (refreshQueues) and its chain never
    // rejects; every probe failure still lands on that account's
    // connection status with its real cause when it completes.
    for (const account of config.accounts) void refresh(account)
    // The 30-minute catalog tick: refreshes EVERY account's catalog
    // (fire-and-forget; probe requests cost nothing) so fresh models appear
    // without a restart. Runs regardless of config.auto - every account
    // benefits. Registered through the injectable registrar so unit tests
    // trigger the tick manually.
    const catalogTimer = catalogTick(() => void refreshAllCatalogs(), CATALOG_REFRESH_MS)
    catalogTimer.unref()
    // Bootstrap the pinned runtime in the background when nothing compatible
    // exists: server startup must never block on an install. The runtime is
    // ACCOUNT-INDEPENDENT (only the credential stores differ), so when this
    // call actually installed it, refresh EVERY account so its models appear.
    ensureRuntime().then(
      async (info) => {
        if (info.installed) for (const account of config.accounts) await refresh(account)
      },
      (error: unknown) => {
        console.error("Mistral Vibe runtime bootstrap failed", error instanceof Error ? error.message : String(error))
      },
    )
    // New-version telemetry, gated by the 'updateCheck' option: fire and
    // forget on the server side (feeds the on-demand command; the TUI/GUI
    // parts run their own gated checks for the toasts). Silent by contract.
    // The JSON boundary converts undefined optionals to null explicitly.
    void checkForUpdates(config, {
      read: async () => {
        const stored = (await ctx.storage.get("update")) as
          { available?: string | null; lastCheck?: number; lastNotifiedAt?: number | null } | undefined
        if (!stored) return undefined
        return {
          available: stored.available ?? undefined,
          lastCheck: stored.lastCheck ?? 0,
          lastNotifiedAt: stored.lastNotifiedAt ?? undefined,
        }
      },
      write: async (state) =>
        void (await ctx.storage.set("update", {
          available: state.available ?? null,
          lastCheck: state.lastCheck,
          lastNotifiedAt: state.lastNotifiedAt ?? null,
        })),
    })
    // The visibility commands' catalog reader: the in-memory catalogs map
    // first (exactly the state the provider registration was built from), the
    // storage copy as the fallback for an account the map does not hold.
    const readCatalogRaw = async (accountId: string): Promise<unknown> => {
      const inMemory = catalogs.get(accountId)
      if (inMemory !== undefined) return inMemory
      return ctx.storage.get(`catalog:${accountId}`)
    }
    // The on-demand version command: installed vs latest plus the upgrade
    // instructions, outside every gate (the user asked). Steered into the
    // session like every opencode command. Guided onboarding lives in the
    // accounts command: its login verb, and its add verb's launch of the
    // sign-in for the ad-hoc account the name derives.
    await ctx.command.transform((editor) => {
      editor.add({
        name: "opencode-mistral-vibe:version",
        description: "Show the installed and latest opencode-mistral-vibe versions",
        execute: async (input) => {
          const text = await versionReport()
          await ctx.session.prompt({
            ...input.prompt,
            sessionID: input.sessionID,
            text,
            delivery: input.delivery,
          })
        },
      })
      // The report command: collect the plugin-side diagnostics and steer ONE
      // instruction message; the AGENT drafts and delivers the GitHub issue
      // under opencode's permission machinery (plan-report-issue-execution.md T2).
      // Last-known state only - connection status and the stored catalog are
      // read, never probed; every per-account failure is captured with its real
      // cause and an assembly failure steers the real error once.
      editor.add({
        name: "opencode-mistral-vibe:report",
        description:
          "Collect plugin diagnostics (version, platform, account statuses, log pointers) and steer the agent to draft a GitHub bug report for your approval.",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          const readCatalogState = async (accountId: string): Promise<Field<boolean>> =>
            captureField(async () => {
              const stored = await ctx.storage.get(`catalog:${accountId}`)
              if (stored === undefined || stored === null) throw new Error("no catalog loaded yet")
              const parsed = Catalog.safeParse(stored)
              if (!parsed.success) throw new Error(`the stored catalog did not parse: ${parsed.error.message}`)
              return parsed.data.models.some((model) => model.authenticated === true)
            })
          const readAccounts = async (): Promise<AccountReport[]> =>
            Promise.all(
              config.accounts.map(async (account) => ({
                name: account.name,
                id: account.id,
                connected: await captureField(
                  async () => (await ctx.integration.connection.active(account.id)) !== undefined,
                ),
                authenticated: await readCatalogState(account.id),
              })),
            )
          let message: string
          try {
            const titleSeed = input.prompt.text.trim() || undefined
            message = buildReportMessage(
              await collectReport({ titleSeed, appVersion: () => ctx.app.version, accounts: readAccounts }),
            )
          } catch (error) {
            message = `The report could not be assembled: ${error instanceof Error ? error.message : String(error)}`
          }
          await steer(message)
        },
      })
      // The help command: steer ONE machine-friendly message listing every
      // command, the options summary and the documentation links (plan
      // -help-command.md). Bare run only - any arg text is ignored. Purely
      // assembled from package metadata and static text (offline); the
      // command-list sync with the registered set is guarded by the
      // unit.index cross-check, the options defaults by the unit.help
      // resolveConfig guard. An assembly failure steers the real error once.
      editor.add({
        name: "opencode-mistral-vibe:help",
        description: "Show the plugin's commands, options summary and documentation links",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          let message: string
          try {
            message = buildHelpMessage()
          } catch (error) {
            message = `The help message could not be assembled: ${error instanceof Error ? error.message : String(error)}`
          }
          await steer(message)
        },
      })
      // The visibility commands (plan-visibility-commands.md T3): each steers
      // exactly ONE message; every failure is assembled into the message with
      // its real cause (never masked, never thrown past the command).
      editor.add({
        name: "opencode-mistral-vibe:status",
        description:
          "Show per-account connection, budget, usage limits, cooldowns, catalog sources, the runtime line and the zero-spend health probes",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          try {
            // The SAME refresh-then-publish the refresh command and the
            // 5-minute cadence run, BEFORE the snapshot: the status reads
            // genuinely fresh figures and the TUI's sidebar receives the
            // updated push (running status leaves the sidebar current).
            // Zero-spend discipline holds: this is the budget GET the
            // cadence runs, never a completion; a failure logs its real
            // cause and the snapshot still renders the recorded state.
            await refreshAndPublish()
          } catch (error) {
            console.error("Mistral Vibe status refresh failed", error instanceof Error ? error.message : String(error))
          }
          let message: string
          try {
            message = buildStatusMessage(
              await collectStatus({
                accounts: async () => config.accounts,
                catalog: readCatalogRaw,
                connection: (accountId) => ctx.integration.connection.active(accountId),
                auto: () => config.auto,
                python: resolvePython,
                managed: () => managedRuntime(runtimeBase()),
              }),
            )
          } catch (error) {
            message = `The status could not be assembled: ${error instanceof Error ? error.message : String(error)}`
          }
          await steer(message)
        },
      })
      editor.add({
        name: "opencode-mistral-vibe:models",
        description: "List each account's models with costs and authenticated state",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          let message: string
          try {
            message = buildModelsMessage(
              await collectModels({
                accounts: async () => config.accounts,
                catalog: readCatalogRaw,
              }),
            )
          } catch (error) {
            message = `The models list could not be assembled: ${error instanceof Error ? error.message : String(error)}`
          }
          await steer(message)
        },
      })
      editor.add({
        name: "opencode-mistral-vibe:refresh",
        description: "Refresh every account's catalog and budget now, then summarize",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          try {
            // The SAME refresh paths the 30-minute catalog tick and the
            // 5-minute budget cadence use - now unconditional for the budgets
            // (the cadence is always-on) and followed by the usage-snapshot
            // publish; both record every failure with their real cause (the
            // summary below renders the recorded state), so a rejection here is
            // defensive and logged - never rethrown, the command still steers
            // its one message.
            await refreshAllCatalogs()
            await refreshBudgets()
            await publishSnapshot()
          } catch (error) {
            console.error("Mistral Vibe refresh command failed", error instanceof Error ? error.message : String(error))
          }
          let message: string
          try {
            message = buildRefreshMessage(
              await collectRefresh({
                accounts: async () => config.accounts,
                catalog: readCatalogRaw,
                auto: () => config.auto,
              }),
            )
          } catch (error) {
            message = `The refresh summary could not be assembled: ${error instanceof Error ? error.message : String(error)}`
          }
          await steer(message)
        },
      })
      // The two usage-surface visibility toggles: each flips its own persisted
      // setting through the SAME durable storage surface the TUI reads (the
      // cross-process seam the credential-death store rides: the server writes
      // the key, the TUI's storage.store reads it at registration), then steers
      // exactly ONE confirmation stating the new state. No config file is
      // edited - the state lives in the durable store only. The visible
      // default is today's behavior, so the first toggle hides; a hidden
      // setting skips its surface's claim at the next registration (a TUI
      // restart or plugin reload), honestly absent, and showing claims it
      // back unchanged. A storage failure steers its real cause inline
      // (never masked, never thrown past the command).
      const addVisibilityToggle = (name: string, key: string, label: string, description: string) =>
        editor.add({
          name,
          description,
          execute: async (input) => {
            const steer = (text: string) =>
              ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
            let message: string
            try {
              const shown = toggleVisible(await ctx.storage.get(key))
              await ctx.storage.set(key, { visible: shown })
              message = `${label} usage data: ${shown ? "shown" : "hidden"}`
            } catch (error) {
              message = `The ${label.toLowerCase()} usage setting could not be toggled: ${
                error instanceof Error ? error.message : String(error)
              }`
            }
            await steer(message)
          },
        })
      addVisibilityToggle(
        "opencode-mistral-vibe:sidebar-usage",
        "sidebar-usage-visible",
        "Sidebar",
        "Toggle the TUI sidebar's Mistral Vibe usage block between shown and hidden",
      )
      addVisibilityToggle(
        "opencode-mistral-vibe:statusbar-usage",
        "statusbar-usage-visible",
        "Status bar",
        "Toggle the TUI status bar's Mistral Vibe usage data between shown and hidden",
      )
      // The config-ux command (plan-config-ux-02-execution.md T2, citing D1/D3):
      // it steers exactly ONE instruction message. The remove/rename verbs and
      // every config-edit instruction are STEER-ONLY - the plugin never writes
      // a config file, never touches a credential store and never claims an
      // account is live (ctx.options was resolved once at setup, so any new
      // account appears only after opencode reloads the edited config; the
      // agent performs the surgical comment-preserving edit under opencode's
      // permission machinery). The login verb - and the add verb's launch -
      // run the plugin's ONE action, the guided sign-in above. An unknown
      // login name only PROPOSES creating the account: the acceptance gate IS
      // the add command, the rejection is doing nothing. Every validation
      // failure steers its real cause inline (never-mask).
      editor.add({
        name: "opencode-mistral-vibe:accounts",
        description:
          "Add, remove or rename a Vibe account, or run its guided login (the command edits the config itself; the agent steer is the fallback)",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          let message: string
          try {
            const parsed = parseAccountsArg(input.prompt.text.trim(), config.accounts)
            const names = config.accounts.map((account) => account.name)
            if (parsed.verb === "usage") {
              message =
                `Usage: /opencode-mistral-vibe:accounts add <name> [--copy-login] | remove <name> [--delete-credentials] | rename <old> <new> | login <name>. ` +
                `Configured accounts: ${names.join(", ")}.`
            } else if (parsed.verb === "add") {
              // The D3 idempotent path lives in the builder: an already
              // configured name (matched case-insensitively or by account id,
              // the command's own pattern) steers the no-edit login pointer -
              // and never runs the --copy-login copy.
              const existing = config.accounts.find(
                (entry) => entry.name.toLowerCase() === parsed.name.toLowerCase() || entry.id === parsed.name,
              )
              if (existing !== undefined) {
                message = buildAddInstruction(existing, config.accounts)
              } else {
                const validated = validateNewAccountName(parsed.name, config.accounts)
                if (validated.ok) {
                  // --copy-login (never automatic): the one-time original-store
                  // copy runs BEFORE the guided sign-in - the plugin's only
                  // other action - and its REAL outcome (or the caught fs
                  // error's cause, never masked) rides the steer. Without the
                  // flag no copy code runs at all.
                  let copyOutcome: CopyLoginOutcome | undefined
                  if (parsed.copyLogin) {
                    try {
                      copyOutcome = await copyOriginalStoreOnce(validated.draft.credentials)
                    } catch (error) {
                      copyOutcome = {
                        status: "error",
                        cause: error instanceof Error ? error.message : String(error),
                      }
                    }
                  }
                  // The PROGRAMMATIC edit: the command performs the config
                  // edit itself (stageAccountsWrite - surgical, comment-
                  // preserving, atomic with a timestamped backup, validated
                  // by re-parse so only this plugin's accounts array
                  // changes) and steers the confirmation. Any staging/apply
                  // failure falls back to the agent steer with the REAL
                  // cause inline (never masked) - the fail-safe path.
                  const staged = stageAccountsWrite(
                    [...config.accounts.map((entry) => ({ name: entry.name })), { name: validated.draft.name }],
                    { current: config.accounts },
                  )
                  if (staged.ok) {
                    const applied = staged.apply()
                    message = applied.ok
                      ? buildAddedConfirmation(validated.draft, applied, { copyOutcome })
                      : editFailed(
                          buildAddInstruction(validated.draft, config.accounts, { copyOutcome }),
                          applied.cause,
                        )
                  } else {
                    message = editFailed(
                      buildAddInstruction(validated.draft, config.accounts, { copyOutcome }),
                      staged.cause,
                    )
                  }
                  // The ad-hoc account derived from the name: onboardLogin
                  // needs no config entry (the store path derives from the
                  // name), so the guided sign-in launches NOW and the account
                  // appears in /connect already logged in once the config
                  // reloads. The derived draft folds in the slug namespace,
                  // completing the all-named Account shape.
                  confirmLogin({ ...validated.draft, namespace: accountSlug(validated.draft.name) }, steer)
                } else {
                  message = `The account cannot be added: ${validated.cause}`
                }
              }
            } else if (parsed.verb === "remove") {
              const account = config.accounts.find(
                (entry) => entry.name.toLowerCase() === parsed.name.toLowerCase() || entry.id === parsed.name,
              )
              if (account === undefined) {
                message = `Unknown account "${parsed.name}". Configured accounts: ${names.join(", ")}.`
              } else {
                // The PROGRAMMATIC edit: the remaining accounts, in their
                // configured order, written by the command itself; the
                // account's OWN credential store is always KEPT (the edit
                // deletes nothing). --delete-credentials stays agent-side:
                // the deletion instruction rides the confirmation verbatim.
                const staged = stageAccountsWrite(
                  config.accounts.filter((entry) => entry.id !== account.id).map((entry) => ({ name: entry.name })),
                  { current: config.accounts },
                )
                if (staged.ok) {
                  const applied = staged.apply()
                  message = applied.ok
                    ? buildRemovedConfirmation(account.name, account, applied, {
                        deleteCredentials: parsed.deleteCredentials,
                      })
                    : editFailed(
                        buildRemoveInstruction(account.name, account, {
                          deleteCredentials: parsed.deleteCredentials,
                        }),
                        applied.cause,
                      )
                } else {
                  message = editFailed(
                    buildRemoveInstruction(account.name, account, {
                      deleteCredentials: parsed.deleteCredentials,
                    }),
                    staged.cause,
                  )
                }
              }
            } else if (parsed.verb === "login") {
              // The former standalone login command, as a verb: the same
              // case-insensitive lookup by name or account id, the same guided
              // sign-in launch below. The WHOLE tail is the name here
              // (multi-word names are one name), so the add-only --copy-login
              // flag would otherwise be read as part of a name - it is
              // rejected with its own usage message instead.
              if (parsed.name.includes("--copy-login")) {
                message =
                  `The --copy-login flag belongs to the add verb: /opencode-mistral-vibe:accounts add <name> [--copy-login] ` +
                  `(it copies the original store's login into the new account's own store before the guided sign-in). ` +
                  `The login verb signs in fresh into the configured account's own store: /opencode-mistral-vibe:accounts login <name>.`
              } else {
                const account = config.accounts.find(
                  (entry) => entry.name.toLowerCase() === parsed.name.toLowerCase() || entry.id === parsed.name,
                )
                if (account === undefined) {
                  message =
                    `Account "${parsed.name}" is not configured. Creating it means: the agent sets the \`accounts\` array of the opencode-mistral-vibe plugin options in your opencode config ` +
                    "(you approve the edit under OpenCode's permission gate), and the guided browser sign-in follows. " +
                    `Accept by running: /opencode-mistral-vibe:accounts add ${parsed.name} - it performs both. ` +
                    "Reject by doing nothing - nothing has been changed."
                } else {
                  // ALL-NAMED: one uniform wording for every account - the
                  // login is written DIRECTLY to the account's own credential
                  // store, never the original one.
                  message =
                    `Adding "${account.name}". The browser is opening - sign in as the OTHER account. ` +
                    `The login is written DIRECTLY to ${account.credentials}: your current login is not touched ` +
                    `(no backup, no restore). Waiting up to 10 minutes - I will confirm here when the account is added.`
                  confirmLogin(account, steer)
                }
              }
            } else {
              const validated = validateRename(parsed.oldName, parsed.newName, config.accounts)
              if (!validated.ok) {
                message = `The account cannot be renamed: ${validated.cause}`
              } else {
                // The PROGRAMMATIC rename, BOTH halves, ordered so nothing
                // ever half-happens: stage the config edit (no write yet),
                // move the credential store file, then apply. An apply
                // failure rolls the store file BACK before steering the
                // fallback with the REAL cause inline (never masked).
                const entries = config.accounts.map((entry) =>
                  entry.id === validated.account.id ? { name: validated.draft.name } : { name: entry.name },
                )
                const staged = stageAccountsWrite(entries, { current: config.accounts })
                const fallback = (cause: string) =>
                  editFailed(
                    buildRenameInstruction(
                      validated.account.name,
                      validated.draft.name,
                      validated.account,
                      validated.draft,
                    ),
                    cause,
                  )
                if (!staged.ok) {
                  message = fallback(staged.cause)
                } else {
                  const moved = renameCredentialStore(validated.account.credentials, validated.draft.credentials)
                  if (!moved.ok) {
                    message = fallback(moved.cause)
                  } else {
                    const applied = staged.apply()
                    if (applied.ok) {
                      message = buildRenamedConfirmation(
                        validated.account.name,
                        validated.draft.name,
                        validated.account,
                        validated.draft,
                        applied,
                      )
                    } else {
                      // Roll the store file back: the config write failed, so
                      // the rename must not half-happen (config old, store new).
                      const rolledBack = renameCredentialStore(
                        validated.draft.credentials,
                        validated.account.credentials,
                      )
                      message = fallback(
                        rolledBack.ok
                          ? `${applied.cause} (the credential store was moved back to ${validated.account.credentials})`
                          : `${applied.cause} - AND the credential store rollback failed: ${rolledBack.cause} (the store now sits at ${validated.draft.credentials}; move it back to ${validated.account.credentials} yourself)`,
                      )
                    }
                  }
                }
              }
            }
          } catch (error) {
            message = `The accounts instruction could not be assembled: ${
              error instanceof Error ? error.message : String(error)
            }`
          }
          await steer(message)
        },
      })
    })
    return async () => {
      catalogTimer.clear()
      clearInterval(budgetTimer)
      abort.abort()
      shutdown()
      await events
      // Wipe the auto state and the plugin-local usage figures last: nothing
      // recorded during teardown survives.
      resetAutoState()
      resetUsageStore()
    }
  },
})
