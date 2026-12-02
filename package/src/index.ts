import { Model, Plugin, Provider } from "@opencode/plugin"
import { Schema } from "effect"
import { PACKAGE, VibeModel } from "./model.js"
import { resolveConfig, type Account } from "./config.js"
import { Catalog } from "./protocol.js"
import { configure as configureProcess, ensureRuntime, run, shutdown, vibeLoginHint } from "./process.js"
import { configure as configureRuntime } from "./runtime.js"
import { checkForUpdates, versionReport } from "./update.js"
import { onboardLogin } from "./accounts.js"
import { offered } from "./efforts.js"

// Official Mistral API prices in USD per 1M tokens (mistral.ai/pricing, models.dev provider "mistral").
// Vibe bills the workspace balance / abo credits at exactly these rates, so OpenCode must
// report real costs against the 255 EUR contingency instead of an empty cost list.
const API_PRICES: Record<string, { input: number; output: number; cache: { read: number; write: number } }> = {
  "mistral-large-4-0": { input: 0.7, output: 2.1, cache: { read: 0.07, write: 0 } },
  "mistral-medium-latest": { input: 1.5, output: 7.5, cache: { read: 0.15, write: 0 } },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cache: { read: 0.14, write: 0 } },
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cache: { read: 0.03, write: 0 } },
  "zai-glm-5-3-flash-vibe-free": { input: 0, output: 0, cache: { read: 0, write: 0 } },
}

const apiCost = (modelID: string): Model.Cost[] => {
  const price = API_PRICES[modelID]
  if (!price) return []
  return [
    Schema.decodeSync(Model.Cost)({
      input: price.input,
      output: price.output,
      cache: { read: price.cache.read, write: price.cache.write },
    }),
  ]
}

export default Plugin.define({
  id: "opencode.provider.mistral-vibe",
  async setup(ctx) {
    if (ctx.location.workspaceID !== undefined) return
    // opencode.json plugin options are the ONLY configuration path: resolve
    // once from context.options and thread explicitly into the modules.
    // (Test seams such as the bridge script stay injection-only.)
    const config = resolveConfig(ctx.options)
    configureProcess({ config })
    configureRuntime({ config })
    const abort = new AbortController()
    // Multi-account: every account is its own provider with its own catalog
    // (scoped storage key), connection status and bridge executor. The
    // runtime bootstrap and the update check stay package-level (shared).
    const catalogs = new Map<string, Catalog>()
    for (const account of config.accounts) {
      const saved = Catalog.safeParse(await ctx.storage.get(`catalog:${account.id}`))
      catalogs.set(account.id, saved.success ? saved.data : { type: "catalog", version: "", models: [] })
    }
    await ctx.provider.transform((editor) => {
      for (const account of config.accounts) {
        const catalog = catalogs.get(account.id)
        if (!catalog) continue
        const id = Provider.ID.make(account.id)
        editor.add({
          info: { ...Provider.Info.empty(id), name: account.name, package: `aisdk:${PACKAGE}` },
          models: catalog.models.map((model) => ({
            ...Model.Info.default(id, Model.ID.make(model.id)),
            name: model.name,
            enabled: model.hidden !== true,
            limit: { context: model.context, output: model.output },
            capabilities: { tools: true, input: model.images ? ["text", "image"] : ["text"], output: ["text"] },
            variants: model.efforts
              .filter((effort) => offered(model.id, effort))
              .map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
            // Vibe bills the workspace balance / abo credits at the official Mistral API rates,
            // so report those instead of hiding costs.
            cost: apiCost(model.id),
          })),
        })
      }
    })
    await ctx.integration.transform((editor) => {
      for (const account of config.accounts) {
        editor.update(account.id, (integration) => {
          integration.name = account.name
        })
        editor.method.update({
          integrationID: account.id,
          method: { id: "vibe-login", type: "external", label: "Use Vibe login (vibe --setup)" },
        })
      }
    })
    // One sdk hook per account, scoped to its provider: every model of that
    // provider runs through ITS account's bridge executor (the second
    // VibeModel argument - the same seam the tests use).
    for (const account of config.accounts) {
      await ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE) return
          event.sdk = {
            languageModel: (model: string) =>
              new VibeModel(model, (request, emit, signal) => run(request, emit, signal, account)),
          }
        },
        { providerID: account.id },
      )
    }
    const doRefresh = async (account: Account) => {
      const connection = await ctx.integration.connection.active(account.id)
      if (!connection) return
      const problem = await run(
        { type: "probe" },
        (event) => {
          if (event.type === "catalog") catalogs.set(account.id, event)
        },
        AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
        account,
      ).then(
        () =>
          catalogs.get(account.id)?.models.some((model) => model.authenticated)
            ? undefined
            : `Mistral Vibe is not logged in. Run ${vibeLoginHint()} on the OpenCode server, then reconnect ${account.name}.`,
        (error: unknown) => (error instanceof Error ? error.message : "Mistral Vibe could not be checked"),
      )
      if (abort.signal.aborted) return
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
    for (const account of config.accounts) await refresh(account)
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
    // The on-demand version command: installed vs latest plus the upgrade
    // instructions, outside every gate (the user asked). Steered into the
    // session like every opencode command. The guided onboarding command
    // runs the PLUGIN-OWNED harvest (the user never edits credential files
    // by hand): backup-by-copy -> user login -> harvest -> restore.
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
      editor.add({
        name: "opencode-mistral-vibe:login",
        description: "Add a Mistral Vibe account's login via the guided harvest",
        execute: async (input) => {
          const steer = (text: string) =>
            ctx.session.prompt({ ...input.prompt, sessionID: input.sessionID, text, delivery: input.delivery })
          const wanted = input.prompt.text.trim()
          const names = config.accounts.map((account) => account.name).join(", ")
          if (!wanted) {
            await steer(`Usage: /opencode-mistral-vibe:login <account>. Configured accounts: ${names}.`)
            return
          }
          const account = config.accounts.find(
            (entry) => entry.name.toLowerCase() === wanted.toLowerCase() || entry.id === wanted,
          )
          if (!account) {
            await steer(`Unknown account "${wanted}". Configured accounts: ${names}.`)
            return
          }
          if (account.main) {
            await steer(
              `"${account.name}" is the main account. Running /opencode-mistral-vibe:login ${account.name} will open the browser to sign in and store the login in the original ~/.vibe store (on Windows the plugin launches the setup with the file-keyring environment it needs - a bare vibe --setup in a terminal fails: mistral-vibe#841).`,
            )
            void onboardLogin(account).then(
              async (result) => {
                if (result === "completed") {
                  await steer(`Main account "${account.name}" logged in. Reconnect it in /connect.`)
                  await refresh(account)
                } else {
                  await steer(
                    `Timed out waiting for the login for "${account.name}". Nothing was changed. ` +
                      `Run /opencode-mistral-vibe:login ${account.name} again when ready.`,
                  )
                }
              },
              (error: unknown) => {
                void steer(
                  `The login for "${account.name}" failed: ${
                    error instanceof Error ? error.message : String(error)
                  }. Nothing was changed.`,
                )
              },
            )
            return
          }
          await steer(
            `Adding "${account.name}". The browser is opening - sign in as the OTHER account. ` +
              `The login is written DIRECTLY to ${account.credentials}: your current login is not touched ` +
              `(no backup, no restore). Waiting up to 10 minutes - I will confirm here when the account is added.`,
          )
          void onboardLogin(account).then(
            async (result) => {
              if (result === "completed") {
                await steer(
                  `Account "${account.name}" added - its credential is at ${account.credentials}. ` +
                    `Reconnect "${account.name}" in /connect to load its models.`,
                )
                await refresh(account)
              } else {
                await steer(
                  `Timed out waiting for the login for "${account.name}". Nothing was changed - your current login was never touched. ` +
                    `Run /opencode-mistral-vibe:login ${account.name} again when ready.`,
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
        },
      })
    })
    return async () => {
      abort.abort()
      shutdown()
      await events
    }
  },
})
